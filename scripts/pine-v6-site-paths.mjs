// Usage: node scripts/pine-v6-site-paths.mjs <through> <ticker,...> <probe.pine,...> [first price date] > paths.json
// Lists the site API paths a native v6 probe replay reads for its symbols:
// /instruments/<code> for the symbol information and /pine-data/<ticker> for
// each data request with literal arguments (scripts/pine-v6-requests.mjs),
// encoded exactly as the stock page encodes them (web/src/pine-events.ts).
import {readFileSync} from 'node:fs'

const [through, tickers, probes] = process.argv.slice(2)
if (!through || !tickers || !probes) { process.stderr.write('Usage: node scripts/pine-v6-site-paths.mjs <through> <ticker,...> <probe.pine,...>\n'); process.exit(2) }
const sources = probes.split(',').map(file => readFileSync(file, 'utf8'))
const {probeRequests} = await import('./pine-v6-requests.mjs')
const paths = []
for (const ticker of tickers.split(',')) {
  paths.push('/instruments/' + ticker.split(':').at(-1) + '?date=' + through)
  for (const request of sources.flatMap(source => probeRequests(source, ticker))) {
    const query = new URLSearchParams({function: request.kind, field: request.field, end: through})
    if (request.period !== undefined) query.set('period', request.period)
    if (request.kind === 'financial' && request.period === 'FH') query.set('source_bars', '1')
    paths.push('/pine-data/' + encodeURIComponent(request.key) + '?' + query)
  }
}
// A probe that requests its own symbol with adjustment.dividends or
// adjustment.splits reads the daily prices and the corporate actions from the
// first stored price date (the fourth argument), as loadPineDataset does.
const modes = [...new Set(sources.flatMap(source => [...source.matchAll(/\badjustment\.(dividends|splits)\b/g)].map(m => m[1])))]
if (modes.length) {
  const first = process.argv[5]
  if (!/^\d{4}-\d{2}-\d{2}$/.test(first ?? '')) { process.stderr.write('adjusted requests need the first price date as the fourth argument\n'); process.exit(2) }
  for (const ticker of tickers.split(',')) {
    const [prefix, code] = ticker.includes(':') ? ticker.split(':') : ['TWSE', ticker]
    paths.push('/prices/' + code + '?history=all&end=' + through + '&volume_basis=twse_non_block')
    for (const mode of modes)
      paths.push('/pine-adjustments/' + encodeURIComponent(prefix.replace(/_DLY$/, '') + ':' + code) + '?' + new URLSearchParams({mode, from: first, end: through}))
  }
}
process.stdout.write(JSON.stringify([...new Set(paths)]) + '\n')
