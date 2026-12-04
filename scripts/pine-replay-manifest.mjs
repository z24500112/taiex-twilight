// Usage: node scripts/pine-replay-manifest.mjs [--write]
// Maps every reports/pine-*.json to the command that regenerates it, so the
// reports can be replayed on a new preview build. Prints a summary; --write
// saves reports/pine-replay-manifest.json. Commands come from, in order:
// a documented command that writes this report, the same-named replay script
// with its documented or usage-comment arguments, or a script that names the
// report file. Reports with no recoverable command are listed as orphans.
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {basename, dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const at = (...parts) => resolve(root, ...parts)
const scriptDirs = ['scripts', 'web/tests/browser', 'web/scripts']
const target = 'reports/pine-replay-manifest.json'

const scripts = new Map()
for (const dir of scriptDirs) for (const file of readdirSync(at(dir))) {
  // pine-coverage.mjs reads the reports; it never writes one.
  if (!/^(pine|collect-pine)-.*\.(cjs|mjs)$/.test(file) || file === 'pine-coverage.mjs') continue
  const text = readFileSync(at(dir, file), 'utf8')
  const usage = text.split(/\r?\n/, 8).map(line => /^\/\/\s*(?:Usage:\s*)?(node .*)$/.exec(line)?.[1]).find(Boolean)
  scripts.set(`${dir}/${file}`, {path:`${dir}/${file}`, name:file.replace(/\.(cjs|mjs)$/, ''), text, usage})
}
const byName = new Map()
for (const script of scripts.values()) byName.set(script.name, [...(byName.get(script.name) ?? []), script])

function parse(command) {
  const words = command.trim().split(/\s+/), env = {}
  while (/^[A-Z_]+=/.test(words[0])) { const [key, ...rest] = words.shift().split('='); env[key] = rest.join('=') }
  if (words.shift() !== 'node') return
  const flags = []
  while (words[0]?.startsWith('--')) flags.push(words.shift())
  const script = words.shift()
  return scripts.has(script) ? {env, flags, script, args:words} : undefined
}

const documented = []
const doc = readFileSync(at('web/pine-compatibility.md'), 'utf8').split(/\r?\n/)
doc.forEach((line, index) => {
  for (const match of line.matchAll(/((?:[A-Z_]+=[^ `]+ )*node (?:--experimental-strip-types )?(?:scripts|web)\/[^`]*)/g)) {
    const command = parse(match[1])
    if (command) documented.push({...command, line:index + 1})
  }
})

// The report is the argument a usage comment calls <report>; without one it is
// the first JSON path under reports/ or tmp/.
function reportIndex(command) {
  const usage = scripts.get(command.script).usage
  const placeholders = usage ? parse(usage.replace(/[<\[][^>\]]*[>\]]/g, word => word.replace(/\s+/g, '_')))?.args : undefined
  const named = placeholders?.findIndex(word => /^<report>$/.test(word)) ?? -1
  if (named >= 0 && command.args[named]) return named
  return command.args.findIndex(word => /^(reports|tmp)\/.*\.json$/.test(word))
}

function needs(script, args) {
  const text = scripts.get(script).text, list = []
  if (/pine-test-browser|require\('playwright'\)|from 'playwright'/.test(text)) list.push('playwright')
  if (/TEST_DATABASE_URL|DATABASE_URL/.test(text)) list.push('db')
  if (/PINE_QA_SCOPE|PINE_WEB_DIST|localhost:8080|127\.0\.0\.1:8080/.test(text)) list.push('live-site')
  if (/\.local\//.test(args.join(' '))) list.push('local-corpus')
  return list
}

function entry(report, command, source) {
  const index = reportIndex(command), args = [...command.args]
  if (index >= 0) args[index] = '{report}'
  const preview = args.findIndex(word => /^web\/dist\/[^/]+$/.test(word))
  if (preview >= 0) args[preview] = '{preview}'
  const inputs = args.filter(word => !/^\{/.test(word) && /[\\/]/.test(word))
  const missing = inputs.filter(word => !existsSync(at(word)))
  return {report, status:index < 0 ? 'no-report-argument' : missing.length ? 'missing-input' : 'resolved', source,
    script:command.script, flags:command.flags, args, ...(Object.keys(command.env).length && {env:command.env}),
    needs:needs(command.script, args), ...(missing.length && {missing})}
}

const reports = readdirSync(at('reports')).filter(file => /^pine-.*\.json$/.test(file) && file !== basename(target)).sort()
const entries = reports.map(file => {
  const report = `reports/${file}`, name = file.replace(/\.json$/, '')
  let record
  const direct = documented.filter(command => command.args[reportIndex(command)] === report).at(-1)
  // A native v6 probe report names its testdata input (scripts/pine-v6-reports.mjs).
  const probe = /^pine-v6-(probe|logs)-/.exec(file)?.[1]
  const input = probe && JSON.parse(readFileSync(at(report), 'utf8'))[probe === 'probe' ? 'index' : 'evidence']
  if (input) record = entry(report, {env:{}, flags:['--experimental-strip-types'], script:`scripts/pine-v6-${probe}.cjs`,
    args:['web/dist/pine-preview', `testdata/${input}`, report]}, 'scripts/pine-v6-reports.mjs')
  else if (direct) record = entry(report, direct, `web/pine-compatibility.md:${direct.line}`)
  else {
    const same = byName.get(name) ?? []
    for (const script of same) {
      const staged = documented.filter(command => command.script === script.path).at(-1)
      if (staged) { record = entry(report, staged, `web/pine-compatibility.md:${staged.line}`); break }
      const usage = script.usage && parse(script.usage.replace(/\[[^\]]*\]/g, '').replace(/<preview>/, 'web/dist/pine-preview')
        .replace(/<report>/, report))
      if (usage && !usage.args.some(word => word.startsWith('<'))) { record = entry(report, usage, `${script.path} usage`); break }
      if (usage) record = {report, status:'needs-arguments', source:`${script.path} usage`, script:script.path, usage:script.usage,
        needs:needs(script.path, [])}
      else if (script.path.startsWith('web/scripts/')) {
        // Report rebuilders write to the path they are given, or to their own target with --write.
        const writes = /process\.argv\.includes\('--write'\)/.test(script.text)
        record = {report, status:'resolved', source:`${script.path} rebuilder`, script:script.path, flags:[],
          args:writes ? ['--write'] : ['{report}'], ...(writes && {writes_in_place:true}), needs:[]}
        break
      }
    }
    // web/scripts/pine-X.mjs recomputes reports/pine-taiwan-X.json from records that
    // web/tests/browser/pine-taiwan-X.cjs captured on a build, so a new build needs both steps.
    const rebuilder = scripts.get(`web/scripts/${name.replace(/^pine-taiwan-/, 'pine-')}.mjs`)
    if (rebuilder && (!record || record.status !== 'resolved')) {
      const writes = /process\.argv\.includes\('--write'\)/.test(rebuilder.text)
      record = {report, status:'two-stage', source:`${rebuilder.path} rebuilder`, script:rebuilder.path, flags:[],
        args:writes ? ['--write'] : ['{report}'], ...(writes && {writes_in_place:true}),
        capture:(byName.get(name) ?? []).map(script => script.path), needs:['playwright', 'live-site']}
    }
    if (!record) {
      const writers = [...scripts.values()].filter(script => script.text.includes(file)).map(script => script.path)
      const dated = byName.get(name.replace(/(-oca)?-\d{8}$/, '')) ?? []
      if (/-(legend|workspace)\.json$/.test(file)) record = {report, status:'live-workspace', source:'workspace receipt',
        scripts:writers.length ? writers : ['web/tests/browser/pine-workspace.cjs'], needs:['playwright', 'db', 'live-site']}
      else if (writers.length) record = {report, status:'written-by', source:'named in script', scripts:writers}
      else if (dated.length) record = {report, status:'needs-arguments', source:'dated variant', script:dated[0].path,
        usage:dated[0].usage ?? null, needs:needs(dated[0].path, [])}
      else record = {report, status:'orphan'}
    }
    // Go test logs and API receipts come from a run against the live database.
    if (record.status === 'missing-input' && record.missing.every(word => /^tmp\/.*\.log$/.test(word)))
      record = {...record, status:'needs-live-receipt', needs:[...record.needs, 'db']}
  }
  const json = JSON.parse(readFileSync(at(report), 'utf8'))
  return {...record, runtime_sha256:json.runtime_sha256 ?? null, renderer_sha256:json.renderer_sha256 ?? null,
    ...(json.prior_runtime_sha256 && {prior_runtime_sha256:json.prior_runtime_sha256})}
})

const count = {}
for (const item of entries) count[item.status] = (count[item.status] ?? 0) + 1
const manifest = {description:'Commands that regenerate reports/pine-*.json. Generated by scripts/pine-replay-manifest.mjs.',
  count, entries}
if (process.argv.includes('--write')) writeFileSync(at(target), JSON.stringify(manifest, null, 2) + '\n')
process.stdout.write(JSON.stringify(count) + '\n')
for (const item of entries) if (item.status !== 'resolved')
  process.stdout.write(`${item.status}\t${item.report}\t${item.script ?? item.scripts?.join(',') ?? ''}\t${item.missing?.join(',') ?? item.usage ?? ''}\n`)
