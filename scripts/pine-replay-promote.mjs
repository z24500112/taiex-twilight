// Usage: node scripts/pine-replay-promote.mjs <stage> [--write]
// Promotes the staged reports that scripts/pine-replay-all.mjs classified as
// "same": their content equals the recorded report apart from the build
// hashes. Some evidence checks pin a digest of the whole report, which
// includes those hashes, so each digest of a promoted report is replaced
// where it appears verbatim in the coverage script and the tests. A report
// that is bound to the stock page's renderer, or read together with a legend or
// workspace companion, stays as recorded: those companions need the live site
// and keep the earlier hashes. Without --write it only prints the plan.
import {copyFileSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {basename, dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [stage] = process.argv.slice(2), write = process.argv.includes('--write')
if (!stage || stage.startsWith('--')) {
  process.stderr.write('Usage: node scripts/pine-replay-promote.mjs <stage> [--write]\n')
  process.exit(2)
}
const sha = value => createHash('sha256').update(value).digest('hex')
// The forms in which a report's digest is pinned: its parsed JSON, and its bytes.
const digests = path => {
  const bytes = readFileSync(path)
  return [sha(JSON.stringify(JSON.parse(bytes.toString('utf8')))), sha(bytes)]
}
const pinFiles = ['web/scripts/pine-coverage.mjs',
  ...readdirSync(resolve(root, 'web/tests')).filter(name => name.endsWith('.mjs')).map(name => 'web/tests/' + name)]
const sources = new Map(pinFiles.map(file => [file, readFileSync(resolve(root, file), 'utf8')]))

const companions = readdirSync(resolve(root, 'reports')).filter(name => /-(legend|workspace)\.json$/.test(name))
const companionText = companions.map(name => readFileSync(resolve(root, 'reports', name), 'utf8')).join('\n')
// --keep lists reports that must share a build with a partner which did not
// replay identically, so they keep their recorded build too.
const keepIndex = process.argv.indexOf('--keep')
const keep = new Set(keepIndex < 0 ? [] : process.argv[keepIndex + 1].split(',').map(name => 'reports/' + name.replace(/^reports\//, '')))
function bound(report) {
  if (keep.has(report)) return 'kept with an unreplayed partner'
  const name = basename(report), base = name.replace(/\.json$/, '')
  const recorded = JSON.parse(readFileSync(resolve(root, report), 'utf8'))
  if (recorded.renderer_sha256 || recorded.renderer) return 'renderer'
  if (companions.some(file => file.startsWith(base + '-'))) return 'companion'
  if (companionText.includes(name)) return 'named by a companion'
}

const summary = JSON.parse(readFileSync(resolve(root, stage, 'summary.json'), 'utf8'))
const promoted = [], replacements = [], kept = []
for (const result of summary.results) {
  if (result.result !== 'same') continue
  const reason = bound(result.report)
  if (reason) { kept.push(`${result.report} (${reason})`); continue }
  const recorded = resolve(root, result.report), staged = resolve(root, stage, basename(result.report))
  const before = digests(recorded), after = digests(staged)
  promoted.push({report: result.report, runtime_sha256: result.runtime_sha256})
  for (const [i, old] of before.entries()) {
    for (const [file, text] of sources) {
      const count = text.split(old).length - 1
      if (count) {
        replacements.push({report: result.report, file, form: i ? 'bytes' : 'json', old, new: after[i], count})
        sources.set(file, text.replaceAll(old, after[i]))
      }
    }
  }
  if (write) copyFileSync(staged, recorded)
}
if (write) for (const [file, text] of sources) {
  if (text !== readFileSync(resolve(root, file), 'utf8')) writeFileSync(resolve(root, file), text)
}
process.stdout.write(JSON.stringify({promoted: promoted.length, kept: kept.length, pinsReplaced: replacements.length}) + '\n')
for (const k of kept) process.stdout.write(`kept\t${k}\n`)
for (const r of replacements) process.stdout.write(`pin\t${r.report}\t${r.file}\t${r.form}\t${r.old.slice(0, 8)} -> ${r.new.slice(0, 8)}\t×${r.count}\n`)
