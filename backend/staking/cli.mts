import { readFileSync } from 'node:fs'
import { deepStrictEqual } from 'node:assert'
import { runScenario } from './scenario.mjs'

const args:string[] = process.argv.slice(2)
if (args.length && !(args.length === 1 && args[0] === '--check')) {
  console.error('Usage: node staking/cli.mjs [--check]')
  process.exitCode = 1
} else {
  const result = runScenario()
  if (args[0] === '--check') {
    const saved = JSON.parse(readFileSync(new URL('./example-results.json', import.meta.url), 'utf8'))
    deepStrictEqual(result, saved)
    console.log(JSON.stringify({ matchesPublishedExample: true, scope: result.scope, ...result.final }, null, 2))
  } else {
    console.log(JSON.stringify(result, null, 2))
  }
}
