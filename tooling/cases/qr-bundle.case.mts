import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import qrPatterns from 'qrcode/lib/core/regex.js'
import { staticQrRanges, qrBundle } from '../tools/qr-bundle.mjs'
import { build } from 'esbuild'

test('QR browser range table matches the fixed upstream Unicode pattern', async () => {
  const source = await readFile(new URL('../node_modules/qrcode/lib/core/regex.js', import.meta.url), 'utf8')
  const patched = staticQrRanges(source)
  const line = patched.split('\n').find(value => value.startsWith('const kanji = '))
  assert.ok(line)
  const pattern:string = JSON.parse(line.substring('const kanji = '.length))
  assert.equal(pattern, qrPatterns.KANJI.source)
  assert.throws(() => staticQrRanges(source + '\n'), /dependency changed/)
  const re = new RegExp('^' + pattern + '$')
  for (const value of ['漢字', 'こんにちは', 'アイウ', '§', '±', 'Α', 'А', '日本語', 'OTH', 'u4E00', '123', '#', '字a', '']) {
    assert.equal(re.test(value), qrPatterns.testKanji(value))
  }
})

test('web crypto matches the reviewed QR bundle built from source', async () => {
  const {outputFiles} = await build({
    entryPoints: ['client/browser.js'], absWorkingDir: import.meta.dirname + '/..',
    bundle: true, minify: true, format: 'esm', plugins: [qrBundle], write: false
  })
  assert.equal(outputFiles[0].text, await readFile(new URL('../web/crypto.js', import.meta.url), 'utf8'))
})
