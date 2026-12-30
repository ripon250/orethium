// Development jobs only. Each job owns one fresh directory. Never claim an
// existing folder as scratch, even after an interrupted run.
import { lstatSync, mkdirSync, mkdtempDisposableSync, realpathSync, statfsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { once } from 'node:events'

const root = fileURLToPath(new URL('../', import.meta.url))
const GiB = 1024 ** 3
export function capacity(available: number, estimate: number) {
  if (!Number.isSafeInteger(available) || !Number.isSafeInteger(estimate) || estimate < 0 || available < 0) throw Error('Invalid disk estimate')
  const remaining = available - estimate
  return { available, estimate, remaining, warn: remaining < 60 * GiB,
    inspect: remaining < 40 * GiB, pause: remaining < 25 * GiB }
}

export function budget(bytes: number, dir = root) {
  const fs = statfsSync(dir)
  const report = capacity(fs.bavail * fs.bsize, bytes)
  if (report.warn) console.error('Low build capacity', report)
  if (report.pause) throw Error('Build paused to preserve 25 GiB. Inspect disk usage first.')
  if (report.inspect && process.env.OTH_SPACE_REVIEWED !== 'yes') throw Error('Inspect storage and set OTH_SPACE_REVIEWED=yes for this run only.')
  return report
}

export function disposable(estimate: number) {
  const dir = join(realpathSync(root), '.oth-scratch')
  try { mkdirSync(dir, {mode: 0o700}) } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
  }
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(dir) !== dir) throw Error('Invalid scratch directory')
  budget(estimate, dir)
  return mkdtempDisposableSync(join(dir, 'job-'))
}

async function run(args: string[]) {
  const [action, ...extra] = args
  if (action === 'budget' && extra.length <= 1) {
    console.log(JSON.stringify(budget(Number(extra[0] ?? 0) * GiB)))
    return
  }
  if (action === 'release' && !extra.length) {
    budget(6 * GiB)
    // Reuse dependencies and final targets. Only the intermediate build tree
    // belongs to this process. Cargo locks remain authoritative.
    const tmp = disposable(6 * GiB)
    try {
      const child = spawn('cargo', ['build','--release','--locked','--manifest-path','rust/Cargo.toml','--bin','oth'], {
        shell:false, cwd:root, stdio:'inherit', windowsHide:true,
        env:{...process.env, CARGO_INCREMENTAL:'0', CARGO_BUILD_BUILD_DIR:tmp.path, CARGO_TARGET_DIR:join(root,'rust','target')}
      })
      const [code] = await once(child, 'close')
      if (code !== 0) throw Error('Rust build failed')
    } finally { tmp.remove() }
    return
  }
  if (action === 'emulator' && extra.length === 1 && /^[a-zA-Z0-9._-]{1,64}$/.test(extra[0]) && !extra[0].includes('..')) {
    if (!process.env.ANDROID_HOME) throw Error('Expected a configured Android SDK')
    const emulator = join(resolve(process.env.ANDROID_HOME), 'emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator')
    const tmp = disposable(12 * GiB)
    try {
      const child = spawn(emulator, ['-avd',extra[0],'-no-snapshot','-read-only','-datadir',tmp.path], {
        stdio:'inherit',shell:false,windowsHide:true,env:{...process.env,TEMP:tmp.path,TMP:tmp.path,TMPDIR:tmp.path}
      })
      const [code] = await once(child,'close')
      if (code !== 0) throw Error('Emulator exited with an error')
    } finally { tmp.remove() }
    return
  }
  throw Error('Use budget [GiB], release or emulator NAME')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run(process.argv.slice(2))
