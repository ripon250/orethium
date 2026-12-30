"""Read-only check of Orethium's signed iOS device applications. Python 3.10+."""
from __future__ import annotations

import argparse
import getpass
import hashlib
import json
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import warnings
from datetime import datetime, timedelta, timezone

APPS = {
    "wallet": ("dev.orethium.localwallet", "Orethium"),
    "miner": ("dev.orethium.phoneminer", "OrethiumMiner"),
}
TEAM_KEY = "com.apple.developer.team-identifier"
DEVICE_ID = re.compile(r"(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16})")
MINER_ATS = {"NSExceptionDomains": {"127.0.0.1": {"NSExceptionAllowsInsecureHTTPLoads": True}}}
WALLET_UI = frozenset({
    "index.html", "wallet.js", "wallet.css", "oth.png", "mark.svg",
    "plex-400.woff2", "plex-700.woff2", "OFL.txt", "THIRD-PARTY.txt",
})


def require(ok: bool, why: str) -> None:
    if not ok:
        raise ValueError(why)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def payload(path: Path, limit: int = 8 << 20) -> bytes:
    require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= limit,
            "Missing, linked or oversized bundle member")
    return path.read_bytes()


def check_assets(kind: str, app: Path, source: Path) -> None:
    """Compare every offline asset to independently reviewed package contents."""
    if kind == "miner":
        require(payload(app / "phone.html") == payload(source), "Miner resource mismatch")
        return
    for root in (app / "ui", source):
        require(root.is_dir() and not root.is_symlink() and
                {x.name for x in root.iterdir()} == WALLET_UI, "Unexpected wallet resources")
    for name in WALLET_UI:
        require(payload(app / "ui" / name) == payload(source / name), "Wallet resource mismatch")


def check_policy(kind: str, team: str, pin: str, info: dict, rights: dict, profile: dict,
                 leaf: bytes, now: datetime, device: str | None = None) -> None:
    bundle, program = APPS[kind]
    identity = team + "." + bundle
    expected = {
        "CFBundleIdentifier": bundle, "CFBundleVersion": "29",
        "CFBundleShortVersionString": "0.11.0", "CFBundleExecutable": program,
        "CFBundlePackageType": "APPL", "CFBundleSupportedPlatforms": ["iPhoneOS"],
    }
    require(all(info.get(k) == v for k, v in expected.items()), "Wrong application or build")
    require(info.get("NSAppTransportSecurity", {}) == (MINER_ATS if kind == "miner" else {}),
            "Unexpected transport policy")
    require(not any(info.get(key) for key in (
        "UIBackgroundModes", "CFBundleURLTypes", "NSExtension",
        "UIFileSharingEnabled", "LSSupportsOpeningDocumentsInPlace",
    )), "Unexpected background execution, external entry point or file sharing")
    require(re.fullmatch(r"[A-Z0-9]{10}", team) is not None and digest(leaf) == pin,
            "Unexpected team or signing certificate")
    platforms = profile.get("Platform")
    certificates = profile.get("DeveloperCertificates")
    require(profile.get("TeamIdentifier") == [team] and
            profile.get("ApplicationIdentifierPrefix") == [team] and
            isinstance(platforms, list) and "iOS" in platforms and
            isinstance(certificates, list) and all(isinstance(c, bytes) and c for c in certificates) and
            isinstance(leaf, bytes) and leaf and leaf in certificates, "Provisioning identity mismatch")
    require(profile["CreationDate"] <= now < profile["ExpirationDate"],
            "Provisioning validity window mismatch")
    registered = profile.get("ProvisionedDevices")
    require(isinstance(registered, list) and registered and
            all(isinstance(i, str) and DEVICE_ID.fullmatch(i) for i in registered) and
            len(set(i.upper() for i in registered)) == len(registered) and
            not profile.get("ProvisionsAllDevices", False), "Require a registered-device profile")
    if device is not None:
        require(DEVICE_ID.fullmatch(device) is not None and
                any(i.upper() == device.upper() for i in registered),
                "Device missing from this provisioning profile")
    for settings in (profile["Entitlements"], rights):
        require(settings.get("application-identifier") == identity and
                settings.get(TEAM_KEY) == team and settings.get("get-task-allow", False) is False,
                "Wrong entitlement identity or debugger permission")
    permitted = {"application-identifier", TEAM_KEY, "get-task-allow", "keychain-access-groups"}
    require(rights.keys() <= permitted and
            rights.get("keychain-access-groups", []) in ([], [identity]),
            "Unexpected app entitlement or shared keychain")


def apple(*args: str) -> bytes:
    return subprocess.run(args, check=True, capture_output=True, timeout=60,
                          env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}).stdout


def verify(kind: str, path: Path, source: Path, team: str, pin: str,
           check_device: bool = False) -> dict:
    require(sys.platform == "darwin", "Signed applications require macOS verification tools")
    require(re.fullmatch(r"[A-Z0-9]{10}", team) is not None and
            re.fullmatch(r"[0-9a-f]{64}", pin) is not None, "Invalid team or SHA-256 pin")
    require(path.is_dir() and not path.is_symlink() and path.suffix == ".app",
            "Select an extracted signed .app")
    app = path.resolve(strict=True)
    src = source.resolve(strict=True)
    require(not src.is_relative_to(app) and not app.is_relative_to(src),
            "Supply reviewed source assets from a separate location")
    for entry in app.rglob("*"):
        require(not entry.is_symlink() and (entry.is_file() or entry.is_dir()),
                "Unexpected link or special file")
    bundle, program = APPS[kind]
    requirement = f'anchor apple generic and identifier "{bundle}" and certificate leaf[subject.OU] = "{team}"'
    codesign = "/usr/bin/codesign"
    verify_args = (codesign, "--verify", "--deep", "--strict", "--all-architectures",
                   "-R=" + requirement, str(app))
    apple(*verify_args)
    require(apple("/usr/bin/lipo", "-archs", str(app / program)).split() == [b"arm64"],
            "Require the ARM64 device binary")
    info = plistlib.loads(payload(app / "Info.plist"))
    rights = plistlib.loads(apple(codesign, "--display", "--entitlements", "-", "--xml", str(app)))
    profile = app / "embedded.mobileprovision"
    profile_digest = digest(payload(profile))
    program_digest = digest(payload(app / program, 128 << 20))
    details = plistlib.loads(apple("/usr/bin/security", "cms", "-D", "-i", str(profile)))
    with tempfile.TemporaryDirectory() as folder:
        prefix = str(Path(folder) / "leaf")
        apple(codesign, "--display", "--extract-certificates=" + prefix, str(app))
        leaf = payload(Path(prefix + "0"))
    device = None
    if check_device:
        require(sys.stdin.isatty(), "Device matching requires an interactive terminal")
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            device = getpass.getpass("Dedicated test device UDID (hidden): ").strip()
    check_policy(kind, team, pin, info, rights, details, leaf,
                 datetime.now(timezone.utc).replace(tzinfo=None), device)
    check_assets(kind, app, src)
    apple(*verify_args)
    require(digest(payload(profile)) == profile_digest and
            digest(payload(app / program, 128 << 20)) == program_digest,
            "Profile or application changed during verification")
    return {"bundle": bundle, "version": "0.11.0", "build": 29,
            "team": team, "certificateSha256": pin, "signedBundleVerified": True,
            "offlineAssetsMatched": True, "physicalDeviceTested": False,
            "profileSha256": profile_digest, "executableSha256": program_digest,
            "deviceMembershipChecked": check_device}


def self_test() -> None:
    """Synthetic data only. No Apple certificate, provisioning profile or device."""
    def rejected(fn):
        try:
            fn()
        except ValueError:
            return
        raise RuntimeError("Invalid fixture accepted")

    team, leaf = "T123456789", b"synthetic signing identity"
    now = datetime(2026, 1, 1)
    for kind, (bundle, program) in APPS.items():
        rights = {"application-identifier": team + "." + bundle, TEAM_KEY: team,
                  "get-task-allow": False, "keychain-access-groups": [team + "." + bundle]}
        info = {"CFBundleIdentifier": bundle, "CFBundleExecutable": program,
                "CFBundleShortVersionString": "0.11.0", "CFBundlePackageType": "APPL",
                "CFBundleVersion": "29", "CFBundleSupportedPlatforms": ["iPhoneOS"]}
        if kind == "miner":
            info["NSAppTransportSecurity"] = MINER_ATS
        enrolled = ["ABCD1234-0000012345ABCDEF", "4" * 40]
        profile = {"TeamIdentifier": [team], "ApplicationIdentifierPrefix": [team],
                   "Platform": ["iOS"], "DeveloperCertificates": [leaf],
                   "ProvisionedDevices": enrolled, "CreationDate": now,
                   "ExpirationDate": now + timedelta(days=1), "Entitlements": rights}
        def test(i=info, r=rights, p=profile, cert=leaf, device=None):
            check_policy(kind, team, digest(leaf), i, r, p, cert, now, device)
        test()
        test(device=enrolled[0].lower())
        test(device=enrolled[1])
        rejected(lambda: test(device="3" * 40))
        rejected(lambda: test(device=""))
        rejected(lambda: test(p={**profile, "ProvisionedDevices": ["invalid"]}))
        rejected(lambda: test(p={**profile, "ProvisionedDevices": enrolled + [enrolled[0].lower()]}))
        rejected(lambda: test(p={**profile, "ProvisionsAllDevices": True}))
        rejected(lambda: test(p={**profile, "Platform": "iOS"}))
        rejected(lambda: test(p={**profile, "DeveloperCertificates": leaf}))
        rejected(lambda: test(p={**profile, "DeveloperCertificates": [leaf, "invalid"]}))
        rejected(lambda: test(p={**profile, "CreationDate": now + timedelta(hours=1)}))
        rejected(lambda: test(p={**profile, "Entitlements": {**rights, "get-task-allow": True}}))
        rejected(lambda: test(i={**info, "UIBackgroundModes": ["processing"]}))
        rejected(lambda: test(i={**info, "CFBundleURLTypes": [{"CFBundleURLSchemes": ["oth"]}]}))
        rejected(lambda: test(i={**info, "UIFileSharingEnabled": True}))
        rejected(lambda: test(i={**info, "NSAppTransportSecurity": {"NSAllowsArbitraryLoads": True}}))
        rejected(lambda: test(cert=b"other"))
        rejected(lambda: test(i={**info, "CFBundleVersion": "28"}))
        rejected(lambda: test(i={**info, "CFBundleSupportedPlatforms": ["iPhoneSimulator"]}))
        rejected(lambda: test(r={**rights, "get-task-allow": True}))
        rejected(lambda: test(r={**rights, "keychain-access-groups": ["shared"]}))
        rejected(lambda: test(r={**rights, "application-identifier": "another.app"}))
        rejected(lambda: test(p={**profile, "ProvisionedDevices": []}))
        rejected(lambda: test(p={**profile, "ExpirationDate": now}))
        with tempfile.TemporaryDirectory() as temp:
            app = Path(temp) / "App"
            folder = Path(temp) / "Reviewed"
            folder.mkdir()
            (app / "ui").mkdir(parents=True)
            names = WALLET_UI if kind == "wallet" else {"phone.html"}
            src = folder if kind == "wallet" else folder / "phone.html"
            target = app / "ui" if kind == "wallet" else app
            for name in names:
                (folder / name).write_bytes(b"reviewed")
                (target / name).write_bytes(b"reviewed")
            check_assets(kind, app, src)
            (target / sorted(names)[0]).write_bytes(b"changed")
            rejected(lambda: check_assets(kind, app, src))
    print("Both app policies passed synthetic checks. No Apple signature or device was tested.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--kind", choices=APPS)
    parser.add_argument("--app", type=Path)
    parser.add_argument("--assets", type=Path)
    parser.add_argument("--team")
    parser.add_argument("--certificate-sha256")
    parser.add_argument("--check-device", action="store_true",
                        help="Prompt privately for a lab device UDID and check profile membership")
    args = parser.parse_args()
    inputs = [args.kind, args.app, args.assets, args.team, args.certificate_sha256]
    if args.self_test and not args.check_device and all(x is None for x in inputs):
        self_test()
    elif not args.self_test and all(inputs):
        try:
            print(json.dumps(verify(*inputs, args.check_device), indent=2))
        except ValueError as exc:
            sys.exit(str(exc))
        except (AttributeError, KeyError, TypeError, OSError, subprocess.SubprocessError,
                EOFError, getpass.GetPassWarning, plistlib.InvalidFileException):
            sys.exit("Apple signature, bundle or provisioning check failed")
    else:
        parser.error("Use --self-test alone or supply all five verification options")
