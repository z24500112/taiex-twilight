// Usage: node scripts/pine-v6-reports.mjs <preview> [--out <dir>] [--only <regex>] [--jobs <n>]
// Replays every native TradingView v6 probe in testdata on a preview build:
// each probe index (testdata/pine-tv-taiwan-v6-<topic>-<date>.json with
// "captures") with scripts/pine-v6-probe.cjs into <dir>/pine-v6-probe-<topic>.json,
// and each Pine Logs evidence file (with "logs") with scripts/pine-v6-logs.cjs
// into <dir>/pine-v6-logs-<topic>.json, and each live one-minute probe (captures
// with "live" and "reload") with scripts/pine-taiwan-v6-realtime.cjs into
// <dir>/pine-v6-realtime-<topic>.json. <dir> defaults to reports/, where
// web/scripts/pine-probe-certificates.mjs reads them for the build that wrote
// them. Prints one line per probe and exits non-zero if a replay failed to run.
import {spawn} from 'node:child_process'
import {mkdirSync, readFileSync, readdirSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const option = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1] }
const preview = argv[0]
if (!preview || preview.startsWith('--')) {
  process.stderr.write('Usage: node scripts/pine-v6-reports.mjs <preview> [--out <dir>] [--only <regex>] [--jobs <n>]\n')
  process.exit(2)
}
const out = option('--out') ?? 'reports', only = option('--only') && new RegExp(option('--only'))
const jobs = Number(option('--jobs') ?? 2)
mkdirSync(resolve(root, out), {recursive: true})

const probes = []
for (const file of readdirSync(resolve(root, 'testdata')).sort()) {
  const match = /^pine-tv-taiwan-v6-([a-z0-9-]+?)-\d{8}\.json$/.exec(file)
  if (!match || (only && !only.test(match[1]))) continue
  const json = JSON.parse(readFileSync(resolve(root, 'testdata', file), 'utf8'))
  // A looks index (snapshots with "images") is reviewed side by side, not
  // replayed: web/tests/browser/pine-looks-workspace.cjs draws its probes.
  if (Array.isArray(json.captures) && json.captures.some(capture => capture.images)) continue
  // Live one-minute probes (Pine Logs of real-time executions and of the
  // reload) are replayed tick by tick.
  if (Array.isArray(json.captures) && json.captures.length && json.captures.every(capture => capture.live && capture.reload))
    probes.push({topic: match[1], script: 'scripts/pine-taiwan-v6-realtime.cjs', input: 'testdata/' + file,
      report: `${out}/pine-v6-realtime-${match[1]}.json`})
  else if (Array.isArray(json.captures)) probes.push({topic: match[1], script: 'scripts/pine-v6-probe.cjs', input: 'testdata/' + file,
    report: `${out}/pine-v6-probe-${match[1]}.json`})
  else if (Array.isArray(json.logs) && json.program) probes.push({topic: match[1], script: 'scripts/pine-v6-logs.cjs', input: 'testdata/' + file,
    report: `${out}/pine-v6-logs-${match[1]}.json`})
}

function replay(probe) {
  return new Promise(done => {
    const child = spawn(process.execPath, ['--experimental-strip-types', probe.script, preview, probe.input, probe.report],
      {cwd: root, stdio: ['ignore', 'pipe', 'pipe']})
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    child.on('close', code => {
      const summary = output.split('\n').filter(line => /^\{"(rows|status)"/.test(line)).at(-1) ?? output.trim().split('\n').at(-1)
      process.stdout.write(`${code === 0 ? 'ok    ' : 'failed'} ${probe.report} ${summary ?? ''}\n`)
      done(code === 0)
    })
  })
}

let next = 0, failed = 0
await Promise.all(Array.from({length: Math.min(jobs, probes.length)}, async () => {
  while (next < probes.length) if (!await replay(probes[next++])) failed++
}))
process.stdout.write(`${probes.length} probes, ${failed} failed to run\n`)
process.exit(failed ? 1 : 0)
