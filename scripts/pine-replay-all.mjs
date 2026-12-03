// Usage: node scripts/pine-replay-all.mjs <preview> --stage <dir> [--only <regex>] [--jobs <n>] [--timeout <seconds>] [--resume] [--promote]
// Replays every resolved entry of reports/pine-replay-manifest.json on the given
// preview build. Reports are written to the stage directory, never to reports/.
// Each staged report is compared with the recorded one, ignoring the build
// hashes, and classified as same, differs, failed or timeout. --resume compares
// a report already staged by an interrupted run instead of replaying it. --promote copies
// the staged reports classified as same over the recorded ones.
import {spawn} from 'node:child_process'
import {copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {basename, dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const option = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1] }
const preview = argv[0], stage = option('--stage')
if (!preview || preview.startsWith('--') || !stage) {
  process.stderr.write('Usage: node scripts/pine-replay-all.mjs <preview> --stage <dir> [--only <regex>] [--jobs <n>] [--timeout <seconds>] [--promote]\n')
  process.exit(2)
}
const only = option('--only') && new RegExp(option('--only'))
const jobs = Number(option('--jobs') ?? 3), limit = Number(option('--timeout') ?? 900) * 1000
const stageDir = resolve(root, stage)
mkdirSync(stageDir, {recursive:true})

// The build hashes are what a replay is meant to change.
const buildKeys = new Set(['runtime_sha256', 'renderer_sha256', 'prior_runtime_sha256'])
function differences(recorded, replayed, path = '', found = []) {
  if (found.length >= 20) return found
  if (recorded !== null && replayed !== null && typeof recorded === 'object' && typeof replayed === 'object'
    && Array.isArray(recorded) === Array.isArray(replayed)) {
    for (const key of new Set([...Object.keys(recorded), ...Object.keys(replayed)])) {
      if (!buildKeys.has(key)) differences(recorded[key], replayed[key], path ? `${path}.${key}` : key, found)
    }
  } else if (!Object.is(recorded, replayed) && JSON.stringify(recorded) !== JSON.stringify(replayed)) found.push(path)
  return found
}

function classify(entry, staged, seconds) {
  let replayed
  try { replayed = JSON.parse(readFileSync(staged, 'utf8')) } catch (error) {
    return {report:entry.report, result:'failed', seconds, error:`staged report is not JSON: ${error.message}`}
  }
  const paths = differences(JSON.parse(readFileSync(resolve(root, entry.report), 'utf8')), replayed)
  return {report:entry.report, result:paths.length ? 'differs' : 'same', seconds, runtime_sha256:replayed.runtime_sha256 ?? null,
    ...(paths.length && {paths})}
}

function run(entry) {
  const name = basename(entry.report), staged = resolve(stageDir, name)
  if (argv.includes('--resume') && existsSync(staged)) return Promise.resolve({...classify(entry, staged, 0), resumed:true})
  const args = [...entry.flags, entry.script, ...entry.args.map(word => word === '{report}' ? staged : word === '{preview}' ? preview : word)]
  const started = Date.now()
  return new Promise(done => {
    const child = spawn(process.execPath, args, {cwd:root, env:{...process.env, ...entry.env}})
    let output = ''
    const keep = chunk => { output = (output + chunk).slice(-4000) }
    child.stdout.on('data', keep); child.stderr.on('data', keep)
    const timer = setTimeout(() => { child.kill(); done({report:entry.report, result:'timeout', seconds:limit / 1000}) }, limit)
    child.on('error', error => { clearTimeout(timer); done({report:entry.report, result:'failed', error:String(error)}) })
    child.on('exit', code => {
      clearTimeout(timer)
      const seconds = Math.round((Date.now() - started) / 1000)
      if (code !== 0 || !existsSync(staged)) return done({report:entry.report, result:'failed', code, seconds, output:output.slice(-1500)})
      done(classify(entry, staged, seconds))
    })
  })
}

const manifest = JSON.parse(readFileSync(resolve(root, 'reports/pine-replay-manifest.json'), 'utf8'))
const queue = manifest.entries.filter(entry => entry.status === 'resolved' && !entry.writes_in_place && (!only || only.test(entry.report)))
const skipped = manifest.entries.filter(entry => entry.status !== 'resolved' || entry.writes_in_place)
  .map(entry => ({report:entry.report, result:'skipped', reason:entry.status}))
const results = []
let next = 0
await Promise.all(Array.from({length:Math.max(1, jobs)}, async () => {
  while (next < queue.length) {
    const result = await run(queue[next++])
    results.push(result)
    process.stdout.write(`${result.result}\t${result.report}\t${result.seconds ?? ''}s\t${result.paths?.slice(0, 3).join(',') ?? ''}\n`)
  }
}))
results.sort((a, b) => a.report.localeCompare(b.report))
const count = {}
for (const result of [...results, ...(only ? [] : skipped)]) count[result.result] = (count[result.result] ?? 0) + 1
if (argv.includes('--promote')) for (const result of results) if (result.result === 'same')
  copyFileSync(resolve(stageDir, basename(result.report)), resolve(root, result.report))
writeFileSync(resolve(stageDir, 'summary.json'), JSON.stringify({preview, count, results, ...(!only && {skipped})}, null, 2) + '\n')
process.stdout.write(JSON.stringify(count) + '\n')
