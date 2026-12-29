/** Launch only a separately authenticated local build. No PATH search or automatic fallback. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { windowsPin } from './release-pin.mjs';

export const executable = fileURLToPath(new URL(
  process.platform === 'win32' ? '../rust/target/release/oth.exe' : '../rust/target/release/oth',
  import.meta.url,
));

export function verifyRuntime(expected: string | undefined = process.env.OTH_RUST_SHA256 ??
  (process.platform === 'win32' && process.arch === 'x64' ? windowsPin : undefined)): string {
  if (!expected || !/^[a-f0-9]{64}$/.test(expected))
    throw Error('A trusted OTH_RUST_SHA256 is required. See docs/BUILD-20.md.');
  const details = lstatSync(executable, { throwIfNoEntry: false });
  if (!details?.isFile() || details.size > 128 * 1024 * 1024)
    throw Error('Install the verified Rust executable in rust/target/release. See docs/BUILD-20.md.');
  if (createHash('sha256').update(readFileSync(executable)).digest('hex') !== expected)
    throw Error('Native executable mismatch. Check the trusted release or local build pin.');
  return expected;
}

export function requireRustVotes(): void {
  process.env.OTH_RUST_SHA256 = verifyRuntime();
  process.env.OTH_RUST_VALIDATOR = '1';
}
