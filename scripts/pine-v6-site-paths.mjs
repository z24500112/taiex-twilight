// Usage: node scripts/pine-v6-site-paths.mjs <through> <ticker,...> <probe.pine,...> > paths.json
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
process.stdout.write(JSON.stringify([...new Set(paths)]) + '\n')
