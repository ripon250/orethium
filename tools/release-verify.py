"""Build 39 release integrity and isolated Linux recovery tests. Python 3.11+."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
CAT = 'Orethium-0.11.0-Builds.json'
LINUX = 'Orethium-Rust-0.11.0-Linux-x64.tar.gz'
BASE = 'https://github.com/ripon250/orethium/releases/download/v0.11.0-dev.39.1/'


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def run(exe, *args, password=None):
    proc = subprocess.run([str(exe), *map(str,args)],input=password or b'',
                          stdout=subprocess.PIPE, check=True,timeout=240)
    return [json.loads(s) for s in proc.stdout.splitlines()]


def smoke(exe, tmp):
    for seats in (4,7):
        with tempfile.TemporaryDirectory(dir=tmp) as d:
            secret = secrets.token_hex(32).encode() + b'\n'
            net = Path(d) / 'private'
            rows = run(exe,'cluster','exercise',net,seats,27600+seats*20,8,4,0,password=secret)
            end = rows[-1]
            require(len(rows)==10 and end['stage']=='complete' and end['payments']==32
                    and end['liveRejoins']==2 and end['replayedSeats']==seats
                    and end['suite']==4 and end['publicLaunch'] is False,'Incomplete recovery')
            require([x['newVotes'] for x in rows[1:-1]] ==
                    [seats,seats-1,seats-1,seats,seats,seats-1,seats-1,seats],'Vote mismatch')
            seat = net / 'seat-1'
            journal = seat / 'votes.oth'
            initial = journal.read_bytes()
            pin = rows[0]['commitment']
            stamp = run(exe,'node','inspect',seat,pin,password=secret)[0]['journalPin']
            archive = Path(d) / 'cold'
            archive.mkdir(mode=0o700)
            staged = Path(d) / 'new.oth'
            result = run(exe,'storage','auto-stage',seat,pin,stamp,len(initial)//2,1,staged,archive,password=secret)[0]
            require(result['staged'] and result['restoreVerified'] and not result['installed']
                    and staged.stat().st_size<=len(initial)//2 and journal.read_bytes()==initial,'Archive mismatch')
            print(json.dumps(dict(seats=seats,active=staged.stat().st_size,full=len(initial),
                                  transactions=end['payments'],rejoins=end['liveRejoins'],suite=4)))


def download(directory,name,limit,pin):
    require(re.fullmatch(r'Orethium[-.a-zA-Z0-9]{1,110}',name) is not None,'Bad filename')
    require(0<limit<=96*1024*1024,'Invalid size bound')
    with urllib.request.urlopen(BASE+name,timeout=90) as stream:
        require(stream.url.startswith('https://'),'Secure download required')
        data=stream.read(limit+1)
    require(len(data)<=limit and sha(data)==pin,'Unexpected digest for '+name)
    with (directory / name).open('xb') as handle:
        handle.write(data)
    return data


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('verifier',type=Path,help='Independently compiled trusted Rust executable')
    parser.add_argument('--catalog',help='Expected catalog SHA-256 from an independent source')
    parser.add_argument('--package',type=Path,help='Offline folder containing the complete release')
    opts=parser.parse_args()
    exe=opts.verifier.resolve(strict=True)
    require(not opts.package or opts.catalog,'Provide the catalog pin')
    with tempfile.TemporaryDirectory() as work:
        root=Path(work)
        if opts.catalog is None:
            smoke(exe,root)
            return
        require(re.fullmatch('[0-9a-f]{64}',opts.catalog) is not None,'Invalid catalog pin')
        directory=opts.package.resolve(strict=True) if opts.package else root
        if not opts.package:
            data=download(root,CAT,150000,opts.catalog)
            items=json.loads(data)['items']
            require(len(items)==16 and sum(x['size'] for x in items)<256*1024*1024,'Unexpected inventory')
            for item in items:
                data=download(root,item['name'],item['size'],item['sha256'])
                require(len(data)==item['size'],'Unexpected length')
        result=run(exe,'catalog',directory,opts.catalog)[0]
        require(result['verified']==17 and result['manifestSha256']==opts.catalog and result['suite']==4,
                'Catalog verification failed')
        print(json.dumps(result))
        # Extract only the binary and launcher. Never install services in a test.
        with tarfile.open(directory/LINUX,'r:gz') as package:
            seen=set()
            for info in package:
                require(info.isfile() and info.name not in seen and info.name.startswith('orethium/')
                        and '..' not in info.name.split('/') and '\\' not in info.name,'Unexpected member')
                seen.add(info.name)
                if info.name in ('orethium/oth','orethium/run-role'):
                    require(info.size<=64*1024*1024 and info.mode==0o755,'Invalid executable')
                    target=root/Path(info.name).name
                    with target.open('xb') as out,package.extractfile(info) as stream:
                        out.write(stream.read(info.size))
                    target.chmod(0o700)
        require({'orethium/oth','orethium/run-role','orethium/oth@.service','orethium/README.md'}<=seen,
                'Missing Linux kit member')
        require(sha((root/'oth').read_bytes())==(ROOT/'network/linux.sha256').read_text().strip(),
                'Unexpected Linux runtime')
        if os.name=='posix':
            subprocess.run(['sh','-n',str(root/'run-role')],check=True)
            smoke(root/'oth',root)


if __name__=='__main__':
    main()
