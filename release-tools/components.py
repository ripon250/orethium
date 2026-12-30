"""Export a component from a frozen public Git tree without copying any local state.

Each component includes a small manifest and instructions for testing changes with
the corresponding shared runtime. No hooks, Git credentials or worktrees are read.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path, PurePosixPath

UPSTREAM = "https://github.com/ripon250/orethium"
BASE = ["LICENSE", "NOTICE", "THIRD-PARTY.txt", "ARTWORK.md", ".gitignore", ".gitattributes", "SECURITY.md"]
# The same audited browser build is embedded by rust/src/site.rs.
SITE = ["web/", "typescript/web/", "evidence/continuity.json"]
RUST = SITE + ["rust/src/", "rust/tests/", "rust/Cargo.lock", "rust/Cargo.toml", "rust/README.md", "rust/examples/"]
COMPONENTS = {
    "crypto": ("Hybrid signatures", "Hybrid key handling, signature verification, canonical encoding and vote verification.",
               ["rust/src/"+f+".rs" for f in ("wallet", "transfer", "verify", "protected", "shield", "vault", "mesh", "verify_workers")]
               + ["backend/ledger/envelope.mts", "backend/ledger/signatures.mts", "backend/network/protocol.mts", "rust/src/admission.rs", "docs/ADMISSION-23.md", "docs/QUANTUM-SECURITY.md", "ledger/ENVELOPES.md", "rust/envelope-check.mjs", "tooling/rust/envelope-check.mts"], "cargo test --release --locked --manifest-path rust/Cargo.toml"),
    "miner": ("Mining tools", "CPU and GPU miners, proof checks, phone work tickets and pool clients.",
              RUST + ["rust/mobile/gpu/", "rust/miner-interop.mjs", "tooling/rust/miner-interop.mts", "backend/pool/", "backend/ledger/emission.mts", "backend/ledger/mining.mts", "miners/", "pool/", "typescript/web/gpu.ts", "typescript/miners/", "typescript/pool/"],
              "cargo test --release --locked --manifest-path rust/mobile/gpu/Cargo.toml"),
    "sdk": ("TypeScript SDK", "Typed transaction, wallet connection, exchange, proof and native reader clients.",
            ["backend/exchange/", "backend/records.mts", "typescript/sdk/", "typescript/web/portable.ts", "typescript/web/publication.ts", "typescript/web/proof-format.ts", "typescript/tsconfig.json", "sdk/", "API.md"],
            "npm run check:typescript"),
    "sdk-rust": ("Rust SDK", "Native client, hybrid wallet, validator, certified replay and RPC library with locked dependencies.",
                 RUST + ["rust/mobile/", "docs/BUILD-40.md", "docs/JOURNAL-40.md", "docs/OPERATORS-40.md", "docs/COMPATIBILITY-40.md", "docs/BUILD-39.md", "docs/JOURNAL-39.md", "docs/OPERATORS-39.md", "docs/COMPATIBILITY-39.md", "docs/BUILD-38.md", "docs/OPERATORS-38.md", "docs/JOURNAL-38.md", "docs/COMPATIBILITY-38.md", "docs/BUILD-37.md", "docs/OPERATORS-37.md", "docs/JOURNAL-37.md", "docs/COMPATIBILITY-37.md", "docs/BUILD-36.md", "docs/JOURNAL-36.md", "docs/OPERATORS-36.md", "docs/BUILD-35.md", "docs/JOURNAL-35.md", "docs/OPERATORS-35.md", "docs/BUILD-34.md", "docs/JOURNAL-34.md", "docs/OPERATORS-34.md", "docs/BUILD-33.md", "docs/JOURNAL-33.md", "docs/OPERATORS-33.md", "docs/BUILD-32.md", "docs/JOURNAL-32.md", "docs/OPERATORS-32.md", "docs/BUILD-31.md", "docs/JOURNAL-31.md", "docs/OPERATORS-31.md", "docs/BUILD-30.md", "docs/JOURNAL-30.md", "docs/OPERATORS-30.md", "docs/BUILD-29.md", "docs/BUILD-28.md", "docs/JOURNAL-28.md", "docs/OPERATORS-28.md", "docs/BUILD-27.md", "docs/JOURNAL-29.md", "docs/OPERATORS-29.md", "docs/BUILD-26.md", "docs/BUILD-25.md", "docs/ARCHIVE-25.md", "docs/BUILD-24.md", "Start-Rust.ps1", "docs/NATIVE-23.md", "docs/OPERATORS-23.md", "docs/BUILD-23.md", "docs/ADMISSION-23.md", "docs/PORTAL-23.md", "docs/POOL-23.md"], "cargo test --release --locked --manifest-path rust/Cargo.toml"),
    "wallet": ("Wallet", "Browser extension, desktop wallet and offline transfer approval adapters.",
               ["wallets/extension/", "wallets/app.js", "wallets/build.mjs", "wallets/platform.d.ts", "wallets/README.md", "wallets/smoke.mjs", "desktop/", "typescript/wallets/", "rust/mobile/", "typescript/web/wallet.ts", "web/wallet.css"],
               "node wallets/smoke.mjs"),
    "android": ("Android apps", "Android wallet, portfolio, mobile miner and Rust JNI signing bridge.",
                ["wallets/android/", "miners/android/", "companion/", "rust/mobile/", "wallets/README.md", "miners/README.md", "typescript/wallets/"], "cargo test --release --locked --manifest-path rust/mobile/Cargo.toml --features android"),
    "ios": ("iOS apps", "Swift wallet and miner projects with the native Rust wallet adapter. Source for developer testing.",
            ["wallets/ios/", "miners/ios/", "wallets/README.md", "miners/README.md", "rust/mobile/OthWallet.swift", "rust/mobile/oth_wallet.h", "rust/mobile/module.modulemap", "rust/mobile/README.md"],
            "xcodebuild -list -project wallets/ios/Orethium.xcodeproj"),
    "explorer": ("Explorer", "TypeScript block explorer, transaction views, independent reader and verified native queries.",
                 SITE + ["rust/src/site-downloads.json", "rust/src/site-openapi.json", "rust/src/web_auth.rs", "rust/src/web_community.rs", "rust/src/web_explorer.rs", "rust/src/web_services.rs", "rust/src/web_market_archive.rs", "rust/src/web_state.rs", "rust/src/web_write.rs", "rust/src/site.rs", "rust/src/site.css", "rust/src/site.html", "rust/src/explorer.rs", "rust/src/reader.rs", "backend/services/reader.mts", "backend/services/native-rpc.mts", "backend/services/catalog.mts", "backend/network/native.mts", "typescript/web/explorer.ts", "typescript/web/insights.ts", "web/explorer.css", "services/reader.mjs", "services/native-rpc.mjs", "sdk/native.ts", "rust/src/query.rs", "tools/explorer-ui.mjs", "tools/mirror.mjs", "tooling/tools/explorer-ui.mts", "tooling/tools/mirror.mts", "sdk/index.d.mts", "rust/src/recent.rs", "rust/src/views.rs", "rust/src/rpc.rs", "tools/cluster-check.mts", "tools/gateway-check.mts", "API.md"], "node --test test/preview.test.mjs"),
    "web": ("Web client", "TypeScript frontend, wallet interface, landing pages and original design assets.",
            ["typescript/web/", "typescript/client/", "typescript/tsconfig.json", "client/", "web/", "docs/TYPESCRIPT.md", "tools/typescript.mjs", "tools/typescript.mts"], "npm run check:typescript"),
    "docs": ("Developer documentation", "Protocol, deployment, integration and security guides for the Orethium experimental network.",
             ["docs/", "API.md", "INTEGRATION.md", "LOCAL-NETWORK.md", "NETWORK-20.md", "AGILITY.md", "PERFORMANCE.md", "RESEARCH.md", "CONTRIBUTING.md", "web/assets/oth.png", "web/assets/horizon.png"], "npm run review:source"),
}

def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args])

def project(component: str, tree: str, out: Path) -> dict:
    if not re.fullmatch("[0-9a-f]{40}", tree) or git("cat-file", "-t", tree).strip()!=b"tree":
        raise ValueError("Use a full Git tree ID")
    if out.exists() or out.is_symlink():
        raise ValueError("Use a new empty location")
    title, purpose, rules, example = COMPONENTS[component]
    files = {}
    for line in git("ls-tree","-rz",tree).split(b"\0"):
        if not line:
            continue
        meta, raw = line.split(b"\t",1)
        name = raw.decode()
        if name not in BASE and not any(name.startswith(r) if r.endswith("/") else name==r for r in rules):
            continue
        mode, kind, oid = meta.decode().split()
        if any(part.lower() in (".oth-scratch", "target", "node_modules") for part in name.split("/")) or name.lower().endswith(".poolstate"):
            raise ValueError("Unexpected runtime or build data in component")
        if kind!="blob" or mode!="100644" or not re.fullmatch(r"[A-Za-z0-9@._/-]+",name) or any(x in (".","..",".git",".github") for x in name.split("/")) or PurePosixPath(name).is_absolute():
            raise ValueError("Unexpected component entry")
        files[name] = oid
    if not set(BASE).issubset(files) or len(files)<=len(BASE):
        raise ValueError("Incomplete source")
    out.mkdir(mode=0o700,parents=True)
    hashes = {}
    with subprocess.Popen(["git","cat-file","--batch"],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as proc:
        for name,oid in sorted(files.items()):
            proc.stdin.write((oid+"\n").encode())
            proc.stdin.flush()
            blob,kind,size=proc.stdout.readline().split()
            if blob.decode()!=oid or kind!=b"blob" or int(size)>20_000_000:
                raise ValueError("Unexpected Git object")
            data=proc.stdout.read(int(size))
            if len(data)!=int(size) or proc.stdout.read(1)!=b"\n":
                raise ValueError("Truncated object")
            hashes[name]=hashlib.sha256(data).hexdigest()
            f=out/name
            f.parent.mkdir(parents=True,exist_ok=True)
            f.write_bytes(data)
        proc.stdin.close()
        if proc.wait():
            raise RuntimeError("Git object read failed")
    info={"component":component,"tree":tree,"sha256":hashes}
    (out/"SOURCE.json").write_bytes((json.dumps(info,indent=2,sort_keys=True)+"\n").encode())
    direct = component in ("sdk-rust","miner")
    intro = "Run the Cargo command directly from this checkout." if direct else "This focused source checkout shares build dependencies with the core. Use the integration workspace below."
    doc=f"""# Orethium · {title}

{purpose}

**Build 40 · Devnet candidate** · [Core source]({UPSTREAM}/tree/rust-devnet-40) · [Local installation]({UPSTREAM}/blob/rust-devnet-40/docs/BUILD-40.md) · [Project updates](https://x.com/orethium_qt)

{intro} Use disposable credentials and test assets. Suite 04 requires both ML-DSA-65 and SLH-DSA-SHA2-192f. This release has no production approval or external audit.

## Test changes with the rest of the project

Clone the matching release next to this directory. From that checkout, verify and apply this component to a fresh integration copy. Node.js 24.21 or later, Python 3.11 or later and stable Rust are used by the project. Apple builds require Xcode.

```sh
git clone --branch rust-devnet-40 --depth 1 {UPSTREAM}.git ../orethium-base
cd ../orethium-base
python release-tools/components.py integrate {component} ../integration --source ../orethium-{component}
cd ../integration
npm ci --ignore-scripts
{example}
```

SOURCE.json records the exact upstream Git tree and SHA-256 digest of each supplied source. Run the integration command with --edited only for changes you have reviewed. The tool refuses to overwrite an existing integration folder. Work on TypeScript sources before running npm run build:typescript.

[Operating guide]({UPSTREAM}/blob/rust-devnet-40/docs/BUILD-40.md) · [Security policy]({UPSTREAM}/blob/rust-devnet-40/SECURITY.md)
"""
    (out/"README.md").write_bytes(doc.encode())
    return info

def main():
    import tempfile
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("mode",choices=["export","integrate"])
    ap.add_argument("component",choices=sorted(COMPONENTS))
    ap.add_argument("output",type=Path)
    ap.add_argument("--tree")
    ap.add_argument("--source",type=Path)
    ap.add_argument("--edited",action="store_true")
    args=ap.parse_args()
    tree=args.tree or git("rev-parse","HEAD^{tree}").decode().strip()
    if args.mode=="export":
        manifest=project(args.component,tree,args.output)
        print(args.component,len(manifest["sha256"]),tree)
        return
    if args.tree or not args.source or args.output.exists() or args.output.is_symlink():
        ap.error("Integration needs a fresh directory, an exact base checkout and --source")
    source=args.source.resolve(strict=True)
    with tempfile.TemporaryDirectory() as temp:
        expected=project(args.component,tree,Path(temp)/"source")
    if json.loads((source/"SOURCE.json").read_bytes())!=expected:
        raise ValueError("Choose the matching source revision")
    changes={}
    for name,digest in expected["sha256"].items():
        path=source/name
        if path.resolve(strict=True)!=path or not path.is_file() or path.stat().st_size>20_000_000:
            raise ValueError("Invalid component file")
        data=path.read_bytes()
        if hashlib.sha256(data).hexdigest()!=digest:
            if not args.edited:
                raise ValueError("Unreviewed edit: "+name)
            changes[name]=data
    args.output.mkdir(mode=0o700)
    destination=args.output.resolve()
    with tempfile.TemporaryDirectory() as temp:
        # A private index prevents unrelated staged user edits from entering the workspace.
        import os
        env=dict(os.environ,GIT_INDEX_FILE=str(Path(temp)/"index"))
        subprocess.run(["git","read-tree",tree],env=env,check=True)
        subprocess.run(["git","checkout-index","--all","--prefix="+destination.as_posix()+"/"],env=env,check=True)
    for name,body in changes.items():
        (destination/name).write_bytes(body)
    print("Integrated",args.component,"reviewed edits",len(changes))

if __name__=="__main__":
    main()
