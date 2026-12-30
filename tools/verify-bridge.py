"""Exercise native website bridges with two temporary supervised loopback networks.

Usage: python tools/verify-bridge.py PATH_TO_OTH [--sha256 TRUSTED_BINARY_SHA256]
No pre-existing seat, browser profile, server or environment secrets are used.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def child_options(directory):
    return dict(cwd=directory, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                env={k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ})


def ports():
    for _ in range(40):
        start = 21000 + secrets.randbelow(23000)
        try:
            with ExitStack() as reserved:
                for offset in (*range(17), 18, *range(20, 37), 38):
                    sock = reserved.enter_context(socket.socket())
                    sock.bind(("127.0.0.1", start + offset))
                return start
        except OSError:
            continue
    raise RuntimeError("No free pair of loopback port ranges")


class Site:
    def __init__(self, executable, root, count, base):
        self.exe = executable
        self.directory = root / str(count)
        self.password = secrets.token_hex(32).encode("ascii") + b"\n"
        self.site = base + 18
        self.csrf = None
        self.info = self.command("init", self.directory, count, base)
        check(self.info["seats"] == count and self.info["rpcPort"] == base + 10,
              "Unexpected private enrollment")

    def command(self, verb, *args):
        result = subprocess.run([str(self.exe), "node", verb, *map(str, args)],
                                input=self.password, timeout=120,
                                **child_options(self.directory.parent))
        check(result.returncode == 0, "Local node failed during " + verb)
        return json.loads(result.stdout)

    def sign(self, sequence, to, amount):
        return self.command("sign", self.directory / "treasury", self.info["commitment"],
                            sequence, to, amount)

    @contextmanager
    def running(self, *, pilot=None, faucet=False, pilot_pin=None):
        opts = child_options(self.directory.parent)
        if pilot:
            opts["env"]["OTH_PILOT_LINK"] = ",".join(map(str, (
                pilot_pin or pilot.info["genesis"], pilot.info["rpcPort"], pilot.site)))
        args = [str(self.exe), "local", str(self.directory), self.info["commitment"],
                str(self.site), "0", "0", "--pilot-faucet" if faucet else "--no-faucet",
                "--supervised"]
        with ThreadPoolExecutor(max_workers=1) as pool, subprocess.Popen(
                args, stdin=subprocess.PIPE, **opts) as child:
            try:
                child.stdin.write(self.password)
                child.stdin.flush()
                line = pool.submit(child.stdout.readline, 4096).result(timeout=150)
                check(line.endswith(b"\n"), "Local network failed to start")
                msg = json.loads(line)
                check(msg["ready"] and msg["suite"] == 4 and msg["publicLaunch"] is False
                      and msg["genesis"] == self.info["genesis"] and msg["port"] == self.site
                      and msg["seats"] == self.info["seats"] and msg["faucet"] == faucet,
                      "Unexpected supervisor policy")
                state = self.request("state")
                check(state["nativeSite"] is True, "Expected a native website")
                self.csrf = state["token"]
                yield self
            finally:
                self.csrf = None
                # EOF asks this supervisor to release the site and all of its
                # validators. Only reap the test's own process if it stalls.
                child.stdin.close()
                try:
                    child.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=10)
                    raise
            check(child.returncode == 0, "Supervisor exited abnormally")

    def request(self, route, body=None, expected=200, token=None):
        headers = {"Sec-Fetch-Site": "same-origin"}
        payload = None
        if body is not None:
            payload = json.dumps(body, separators=(",", ":")).encode()
            headers.update({"Origin": f"http://127.0.0.1:{self.site}",
                            "Content-Type": "application/json",
                            "X-OTH-Local": token if token is not None else self.csrf})
        with closing(http.client.HTTPConnection("127.0.0.1", self.site, timeout=45)) as connection:
            connection.request("GET" if payload is None else "POST", "/api/" + route,
                               body=payload, headers=headers)
            reply = connection.getresponse()
            check(reply.status == expected, f"{route} returned {reply.status}, expected {expected}")
            check(reply.headers.get_content_type() == "application/json", "Expected JSON")
            data = reply.read(10 * 1024 * 1024)
        result = json.loads(data)
        if expected >= 400:
            check(bool(result.get("error")), "Missing failure message")
        return result


def query(number, method, *params):
    return {"jsonrpc": "2.0", "method": "oth_" + method, "id": number, "params": list(params)}


def rpc(site):
    head = query(9, "getHead")
    supply = query(4, "getSupply")
    account = query(17, "getAccount", site.info["treasury"])
    batch = [head, supply, account, query(11, "getMining")]
    replies = site.request("rpc", batch)
    check([v["id"] for v in replies] == [v["id"] for v in batch], "Batch order changed")
    check(all(v.get("jsonrpc") == "2.0" and "result" in v and "error" not in v
              for v in replies), "Batch contains a failed read")
    check(replies[0] == site.request("rpc", head)
          and replies[0]["result"]["head"]["genesis"] == site.info["genesis"],
          "Batch and single RPC heads disagree")
    write = query(1, "submitActions", site.info["genesis"], [])
    for invalid in ([], [head, head], [head, write], [query(i, "getHead") for i in range(17)],
                    [query(1, "getAccount", "a" * 16384)]):
        site.request("rpc", invalid, 400)
    check("error" in site.request("rpc", write), "Read-only endpoint accepted a write")
    site.request("rpc", batch, 403, "0" * 64)


def snapshot(site, height, tip):
    result = site.request("snapshot")
    pilot = site.info["seats"] == 7
    fmt = "OTH-PILOT-SNAPSHOT-1" if pilot else "OTH-SNAPSHOT-3"
    committee = site.request("committee")
    check(result["format"] == fmt and result["keys"] == committee["keys"]
          and result["genesis"] == committee["genesis"]
          and len(result["keys"]) == site.info["seats"], "Wrong snapshot committee")
    blocks = result["blocks"]
    check(len(blocks) == height + 1 and blocks[0]["hash"] == site.info["genesis"]
          and blocks[-1]["hash"] == result["tip"] == tip
          and result["state"]["network"] == site.info["network"],
          "Snapshot has incorrect tip, size or network")
    for i, block in enumerate(blocks[1:], 1):
        check(block["height"] == i and block["prevHash"] == blocks[i - 1]["hash"]
              and len({v["id"] for v in block["votes"]}) >= (5 if pilot else 3),
              "Broken snapshot chain or missing quorum")
    return result


def linked_payment(dev, pilot):
    source = pilot.info["genesis"]
    target = dev.info["treasury"]  # Real address, unaffiliated with this pilot.
    request = {"to": target, "tip": source}
    status = dev.request("testnet/status")
    check(status["profile"] == "testnet" and status["genesis"] == source
          and status["validatorSuite"] == 4 and status["quorum"] == 5
          and status["height"] == 0 and status["publicLaunch"] is False,
          "Wrong pilot status")
    check(dev.request("testnet/committee") == pilot.request("committee"),
          "Pilot committee was substituted")
    providers = dev.request("testnet/providers")
    check(len(providers) == 7 and sum(row["ready"] for row in providers) >= 5,
          "Pilot provider quorum unavailable")
    dev.request("testnet/block/1", expected=404)
    dev.request("testnet/demo-coins", request, 403)
    pilot.request("testnet/demo-coins", request, 403, dev.csrf)
    grant = pilot.request("testnet/demo-coins", request)
    check(grant["height"] == 1, "Pilot faucet did not finalize")
    pilot.request("testnet/demo-coins", request, 409)
    account_path = "testnet/account/" + target
    funded = dev.request(account_path)
    check(funded["head"]["tip"] == grant["hash"] and funded["balance"] == 100_000_000,
          "Linked account did not refresh after faucet funding")

    payment = pilot.sign(2, target, 123_456)
    signed = {"tip": grant["hash"], "txs": [payment]}
    # Test the linked route using a real, currently valid pilot transaction.
    dev.request("testnet/submit", signed, 403)
    dev.request("submit", {"tip": dev.info["genesis"], "txs": [payment]}, 400)
    pilot.request("testnet/submit", {"tip": grant["hash"], "txs": []}, 400)
    bad = dict(payment, action=dict(payment["action"], amount=123_457))
    pilot.request("testnet/submit", {"tip": grant["hash"], "txs": [bad]}, 400)
    check(dev.request("testnet/status")["tip"] == grant["hash"], "Rejected write moved pilot")
    result = pilot.request("testnet/submit", signed)
    check(result["height"] == 2 and result["txs"] == [{"id": payment["id"]}],
          "Pilot did not certify the expected payment")
    pilot.request("testnet/submit", signed, 409)
    tip = result["hash"]
    check(dev.request("testnet/status")["tip"] == tip, "Linked tip did not update")
    block = dev.request("testnet/block/2")
    check(block == pilot.request("block/2") == dev.request("testnet/block/" + tip)
          and block["hash"] == tip and block["txs"] == [payment], "Pilot block mismatch")
    receipt = dev.request("testnet/transaction/" + payment["id"])
    check(receipt["tx"] == payment and receipt["blockHash"] == tip
          and receipt["verified"] and receipt["votes"] >= 5, "Wrong pilot receipt")
    credits = dev.request("testnet/credits/2")
    check(credits["blockHash"] == tip and credits["total"] == 1
          and credits["items"][0]["txId"] == payment["id"]
          and credits["items"][0]["to"] == target
          and credits["items"][0]["amount"] == 123_456, "Wrong credit projection")
    account = dev.request(account_path)
    check(account == pilot.request(account_path) and account["balance"] == 100_123_456,
          "Wrong pilot balance")
    final = snapshot(pilot, 2, tip)
    check(final["blocks"][2] == block
          and final["state"]["accounts"][target]["balance"] == account["balance"],
          "Pilot snapshot does not reproduce the credited account")
    return tip


def snapshot_limit(pilot, target, tip):
    # Additional offline treasury signatures work without enabling the faucet.
    # Check the last supported height and the first unsupported one.
    for sequence in range(3, 18):
        tx = pilot.sign(sequence, target, 1)
        receipt = pilot.request("testnet/submit", {"tip": tip, "txs": [tx]})
        check(receipt["height"] == sequence and receipt["txs"] == [{"id": tx["id"]}],
              "Unexpected payment while filling the snapshot window")
        tip = receipt["hash"]
        if sequence == 16:
            snapshot(pilot, 16, tip)
    refusal = pilot.request("snapshot", expected=413)
    check("archive" in refusal["error"] and "blocks" not in refusal,
          "Oversize snapshot must direct the operator to the archive tools")
    current = pilot.request("testnet/account/" + target)
    check(current["balance"] == 100_123_471 and current["head"]["tip"] == tip,
          "Snapshot cutoff should not block normal account reads")


def exercise(executable, root):
    base = ports()
    dev = Site(executable, root, 4, base)
    pilot = Site(executable, root, 7, base + 20)
    check(dev.info["genesis"] != pilot.info["genesis"]
          and dev.info["network"] != pilot.info["network"], "Networks must differ")
    with dev.running():
        dev.request("testnet/status", expected=503)
        snapshot(dev, 0, dev.info["genesis"])
    with pilot.running():
        with dev.running(pilot=pilot, pilot_pin=secrets.token_hex(32)):
            dev.request("testnet/status", expected=503)
            dev.request("testnet/block/0", expected=503)
            check(not dev.request("testnet/summary")["available"],
                  "Incorrectly pinned pilot reported as available")
            snapshot(dev, 0, dev.info["genesis"])
        pilot.request("testnet/demo-coins", {"to": dev.info["treasury"],
                                             "tip": pilot.info["genesis"]}, 403)
        snapshot(pilot, 0, pilot.info["genesis"])
    with pilot.running(faucet=True), dev.running(pilot=pilot):
        initial = snapshot(dev, 0, dev.info["genesis"])
        rpc(dev)
        tip = linked_payment(dev, pilot)
        rpc(pilot)
        check(snapshot(dev, 0, dev.info["genesis"]) == initial,
              "Cross-network request changed the four-seat chain")
    with pilot.running():
        snapshot(pilot, 2, tip)
        check(pilot.request("testnet/status")["height"] == 2,
              "Restart lost a finalized pilot block")
        pilot.request("testnet/demo-coins", {"to": dev.info["treasury"], "tip": tip}, 403)
        snapshot_limit(pilot, dev.info["treasury"], tip)
    return {"localOnly": True, "suite": 4, "committees": [4, 7], "devnetHeight": 0,
            "linkedPilotHeight": 2, "linkedCreditMicroOTH": 100_123_456, "crossNetworkWrites": False,
            "snapshotLimit": 16, "pilotHeight": 17, "wrongPinRejected": True,
            "replayed": True, "rpcBatch": True, "publicLaunch": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--sha256", help="independent lowercase SHA-256 executable digest")
    opts = parser.parse_args()
    exe = opts.candidate.resolve(strict=True)
    with exe.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if opts.sha256 is not None:
        check(digest == opts.sha256, "Candidate digest mismatch")
    with tempfile.TemporaryDirectory(prefix="oth-bridge-") as directory:
        result = exercise(exe, Path(directory).resolve())
    print(json.dumps(dict(result, executableSha256=digest), separators=(",", ":")))


if __name__ == "__main__":
    main()
