// Offline utility. This process never reads an account key or submits a transaction.
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { deploy, call, inspect, examples, limits } from './index.mjs'

function load(spec:string) {
  if (/^[1-3]$/.test(spec)) return examples[Number(spec) - 1]
  const info = statSync(spec)
  if (!info.isFile() || info.size > limits.bytes) throw new Error('Use a small .wasm file or a sample number, 1–3.')
  return { name: 'Offline module', code: readFileSync(spec).toString('base64') }
}
/** @param {string[]} argv */
function main(argv:string[]) {
  const [command, spec, ...args]=argv;
  if (!command || command === 'help' || command === '--help') {
    return console.log([
      'node runtime/cli.mjs list',
      'node runtime/cli.mjs inspect <1|2|3|file.wasm>',
      'node runtime/cli.mjs run <1|2|3|file.wasm> <integer> [more integers]',
      'node runtime/cli.mjs export <1|2|3> <new-file.wasm>',
    ].join('\n'))
  }
  if (command === 'list') {
    return examples.forEach((s, i) => console.log(i + 1, s.name, '—', s.description))
  }
  if (!spec) throw new Error('Specify a sample number or a .wasm file.')
  const { name, code } = load(spec)
  const details = inspect(code)
  if (command === 'inspect' && !args.length) return console.log(JSON.stringify({ name, code, ...details }, null, 2))
  if (command === 'export' && /^[1-3]$/.test(spec) && args.length === 1 && args[0].endsWith('.wasm')) {
    writeFileSync(args[0], Buffer.from(code, 'base64'), { flag: 'wx' })
    return console.log('Exported', details.bytes, 'bytes to', args[0])
  }
  if (command !== 'run' || !args.length) throw new Error('Check the arguments with --help.')
  const state:import('./index.mjs').Contracts = {}
  const id = deploy(state, 'offline', code, name)
  const values = args.map(text => {
    if (!/^-?[0-9]+$/.test(text)) throw new Error('Enter a signed integer in decimal notation.')
    return call(state, 'offline', id, Number(text))
  })
  console.log(JSON.stringify({ name, values, calls: state[id].calls }))
}
try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
