// Browser clients use a fixed Unicode range table from qrcode 1.5.4 (MIT).
// See THIRD-PARTY.txt. No input or placeholder substitution constructs escapes.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const range = /(?:[\u3000-\u303F]|[\u3040-\u309F]|[\u30A0-\u30FF]|[\uFF00-\uFFEF]|[\u4E00-\u9FAF]|[\u2605-\u2606]|[\u2190-\u2195]|\u203B|[\u2010\u2015\u2018\u2019\u2025\u2026\u201C\u201D\u2225\u2260]|[\u0391-\u0451]|[\u00A7\u00A8\u00B1\u00B4\u00D7\u00F7])+/
const sourceHash = '974d9358148d11c8e48713ef2da8fc12e597b76f4e6fc6bde00cfe7c8094efa1'

export function staticQrRanges(source: string) {
  if (createHash('sha256').update(source).digest('hex') !== sourceHash)
    throw Error('QR dependency changed. Review the range table before bundling.')
  const from = source.indexOf('let kanji = ')
  const to = source.indexOf('const byte = ')
  if (from < 0 || to <= from) throw Error('Unexpected QR range declaration')
  return source.slice(0, from) + 'const kanji = ' + JSON.stringify(range.source) + '\n\n' + source.slice(to)
}

/** @type {import('esbuild').Plugin} */
export const qrBundle:import("esbuild").Plugin = {
  name: 'static-qr-ranges',
  setup(builder) {
    let matched = false
    builder.onLoad({filter: /[\\/]qrcode[\\/]lib[\\/]core[\\/]regex\.js$/}, async ({path}) => {
      const contents = staticQrRanges(await readFile(path, 'utf8'))
      matched = true
      return {contents, loader: 'js'}
    })
    builder.onEnd(result => {
      if (!matched && !result.errors.length) throw Error('Expected the reviewed QR module in this bundle')
    })
  }
}

if (import.meta.main) {
  const projectFile = (path: string) => fileURLToPath(new URL('../' + path, import.meta.url))
  await build({
    entryPoints: [projectFile('client/browser.js')],
    bundle: true, format: 'esm', minify: true, plugins: [qrBundle],
    outfile: projectFile('web/crypto.js')
  })
}
