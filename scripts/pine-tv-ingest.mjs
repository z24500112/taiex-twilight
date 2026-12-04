// Usage: node scripts/pine-tv-ingest.mjs <downloaded capture.json> [--rows <prefix=namespace,...>] [--site <snapshot.json>] [--from YYYY-MM-DD] [--by-symbol]
// Stores a native TradingView capture saved by scripts/pine-tv-capture.js in
// testdata. The capture's source must equal the probe program
// testdata/<base>.pine, where <base> is the capture name without .json. The
// capture is gzipped as testdata/<base>-<resolution>.json.gz and listed in the
// index testdata/<base>.json with its digests, chart settings and the coverage
// rows that its plot titles exercise.
//
// Plot titles follow "<prefix>:<name>[ variant]". P: titles carry the bar
// inputs (open, high, low, close, volume, time_close). --rows maps the other
// prefixes to a namespace, for example M=math,T=ta: "M:abs int" exercises the
// function math.abs. A prefix mapped to "=" names the row by itself, and a
// "Kind/" prefix selects the coverage kind (Functions by default).
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {basename, dirname, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {gzipSync} from 'node:zlib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [file] = process.argv.slice(2)
const option = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1] }
if (!file) { process.stderr.write('Usage: node scripts/pine-tv-ingest.mjs <capture.json> [--rows M=math,T=ta]\n'); process.exit(2) }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const raw = readFileSync(file)
const capture = JSON.parse(raw.toString('utf8'))
if (capture.tool !== 'pine-tv-capture' || !/^[\w.-]+$/.test(capture.name)) throw Error('not a Pine capture')
const base = capture.name.replace(/\.json$/, '')
const program = `${base}.pine`
const programPath = resolve(root, 'testdata', program)
if (!existsSync(programPath)) throw Error(`missing probe program testdata/${program}`)
const source = readFileSync(programPath, 'utf8').replaceAll('\r\n', '\n')
if (capture.source !== source) throw Error('the captured source differs from the probe program')
const resolution = capture.chart.resolution
// --by-symbol keeps one capture per symbol and resolution, as <base>-<code>-<resolution>.
const code = capture.chart.symbol.split(':').at(-1)
const target = process.argv.includes('--by-symbol') ? `${base}-${code}-${resolution}.json.gz` : `${base}-${resolution}.json.gz`
const packed = gzipSync(raw, {level: 9})
writeFileSync(resolve(root, 'testdata', target), packed)

// A plot title may append a count to the name, as in "M:max5": resolve it
// against the official v6 reference.
const reference = JSON.parse(readFileSync(resolve(root, 'web/pine-reference.json'), 'utf8')).versions['6'].groups
// Financial rows are "<financial_id>/<period>" pairs of the official v6 list.
const financial = JSON.parse(readFileSync(resolve(root, 'web/pine-data-reference.json'), 'utf8')).versions['6'].financial
// The executor index (openpinescript) names the 關鍵字 and 內建 rows, the
// coverage list the 執行語意 and 語法 rows.
const {languageSpec} = await import(pathToFileURL(createRequire(resolve(root, 'web/package.json')).resolve('openpinescript')).href)
const {behaviors, syntaxRows} = await import(pathToFileURL(resolve(root, 'web/scripts/pine-coverage.mjs')).href)
const language = languageSpec(6)
const known = kind => kind === '財報欄位與期間'
  ? new Set(Object.entries(financial).flatMap(([id, periods]) => periods.map(period => id + '/' + period)))
  : kind === '關鍵字' ? new Set(language.keywords) : kind === '內建' ? new Set(language.builtins)
  : kind === '執行語意' ? new Set([...behaviors, 'use_bar_magnifier', 'calc_on_every_history_tick'])
  : kind === '語法' ? new Set(syntaxRows)
  : new Set(reference[kind] ?? [])
const namespaces = Object.fromEntries((option('--rows') ?? '').split(',').filter(Boolean).map(pair => pair.split('=')))
const rows = new Map()
// The native metadata escapes plot titles as HTML text, as in "new&lt;type&gt;".
const plotTitle = title => (title ?? '').replace(/&(lt|gt|quot|#39|amp);/g, (_, e) => ({lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&'})[e])
for (const {title: escaped} of capture.study.plots) {
  const title = plotTitle(escaped)
  const match = /^([A-Za-z]+):(\S+)/.exec(title)
  if (!match || match[1] === 'P') continue
  const mapped = namespaces[match[1]]
  if (mapped === undefined) throw Error(`no namespace for plot prefix ${match[1]} (${title})`)
  const [kind, namespace] = mapped.includes('/') ? mapped.split('/') : ['Functions', mapped]
  const qualify = word => namespace === '' ? word : `${namespace}.${word}`
  let name = qualify(match[2])
  if (!known(kind).has(name) && known(kind).has(qualify(match[2].replace(/\d+$/, '')))) name = qualify(match[2].replace(/\d+$/, ''))
  if (!known(kind).has(name)) throw Error(`${title} names no v6 ${kind} entry: ${name}`)
  const key = `${kind}|${name}`
  if (!rows.has(key)) rows.set(key, {kind, name, columns: []})
  rows.get(key).columns.push(title)
}

// A probe can name further columns of a row in its source, one comment line
// per row: "// @check [Kind/]name column ...". A column is a plot title or a
// field of the drawings the probe leaves after its last bar, as "@lines.color"
// (see scripts/pine-v6-drawings.cjs), or "<title>#color", the colors by bar of
// a plot, plotcandle or plotbar (its colorer) or of a titled bgcolor or barcolor.
const titles = new Set(capture.study.plots.map(p => plotTitle(p.title)))
const plots = capture.study.plots
for (const p of plots) {
  const target = p.type === 'colorer' ? plots.find(t => t.id === p.target)?.title
    : p.type === 'ohlc_colorer' ? plots.find(t => t.type === 'ohlc_open' && t.target === p.target)?.title?.replace(/\.open$/, '')
    : /^(bg|bar)_colorer$/.test(p.type) ? p.title : undefined
  if (target) titles.add(plotTitle(target) + '#color')
}
// "<title>@hline" and "<title>@fill" name an hline's or a fill's settings, and
// "<fill title>#color" a fill's colors by bar.
for (const band of capture.study.bands ?? []) titles.add(band.name + '@hline')
for (const area of capture.study.filledAreas ?? []) {
  titles.add(area.title + '@fill')
  if (area.palette) titles.add(area.title + '#color')
}
for (const line of source.split('\n')) {
  // A name with spaces is quoted, as in 執行語意/"na 與型別轉換".
  const match = /^\/\/ @check (?:([^\s/]+)\/)?("[^"]+"|\S+) (.+)$/.exec(line.trim())
  if (!match) continue
  const kind = match[1] ?? 'Functions', name = match[2].replace(/^"(.*)"$/, '$1')
  if (!known(kind).has(name)) throw Error(`@check names no v6 ${kind} entry: ${name}`)
  const key = `${kind}|${name}`
  if (!rows.has(key)) rows.set(key, {kind, name, columns: []})
  for (const column of match[3].trim().split(/\s+/)) {
    if (!column.startsWith('@') && !titles.has(column)) throw Error(`@check ${name}: no plot titled ${column}`)
    if (column.startsWith('@') && !capture.drawings) throw Error(`@check ${name}: the capture holds no drawings`)
    if (!rows.get(key).columns.includes(column)) rows.get(key).columns.push(column)
  }
}

const indexPath = resolve(root, 'testdata', `${base}.json`)
const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : {
  layout: capture.page, chart: capture.layout, program, source_sha256: sha(source), captures: [], rows: [],
}
if (index.source_sha256 !== sha(source)) throw Error('the index belongs to another revision of the program')
const time = row => new Date(row[0] * 1000).toISOString().slice(0, 10)
const entry = {
  file: target, packed_sha256: sha(packed), json_sha256: sha(raw), captured: capture.captured,
  symbol: capture.chart.symbol, resolution, session: capture.chart.sessionId,
  dividendsAdjustment: capture.chart.dividendsAdjustment, backAdjustment: capture.chart.backAdjustment,
  timezone: capture.chart.symbolInfo?.timezone, rows: capture.rows.length, plots: capture.study.plots.length,
  first: time(capture.rows[0]), last: time(capture.rows.at(-1)), console: capture.console,
}
index.captures = [...index.captures.filter(c => c.file !== target), entry]
// --site names a testdata snapshot of the site's own API responses. The replay
// then reads the chart symbol's information from it instead of the capture.
const site = option('--site')
if (site) {
  if (!existsSync(resolve(root, 'testdata', site))) throw Error(`missing site snapshot testdata/${site}`)
  index.site = {file: site, sha256: sha(readFileSync(resolve(root, 'testdata', site)))}
}
// --from starts the comparison later than 2021-01-01, where the site's own
// data for a request starts later (scripts/pine-v6-probe.cjs).
const from = option('--from')
if (from) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) throw Error('--from takes YYYY-MM-DD')
  index.from = from
}
index.rows = [...rows.values()]
writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')
process.stdout.write(JSON.stringify({index: basename(indexPath), capture: target, rows: index.rows.length, bytes: packed.length}) + '\n')
