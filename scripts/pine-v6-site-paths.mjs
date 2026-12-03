// Usage: node scripts/pine-v6-site-paths.mjs <through> <ticker,...> <probe.pine,...> > paths.json
// Lists the site API paths a native v6 probe replay reads for its symbols:
// /instruments/<code> for the symbol information and /pine-data/<ticker> for
// each request.financial call with literal arguments, encoded exactly as the
// stock page encodes them (web/src/pine-events.ts).
import {readFileSync} from 'node:fs'

const [through, tickers, probes] = process.argv.slice(2)
if (!through || !tickers || !probes) { process.stderr.write('Usage: node scripts/pine-v6-site-paths.mjs <through> <ticker,...> <probe.pine,...>\n'); process.exit(2) }
const calls = probes.split(',').flatMap(file => [...readFileSync(file, 'utf8')
  .matchAll(/request\.financial\(syminfo\.tickerid, "([A-Z0-9_]+)", "([A-Z]+)"/g)].map(m => [m[1], m[2]]))
const paths = []
for (const ticker of tickers.split(',')) {
  paths.push('/instruments/' + ticker.split(':').at(-1) + '?date=' + through)
  for (const [field, period] of calls) {
    const query = new URLSearchParams({function: 'financial', field, end: through})
    query.set('period', period)
    if (period === 'FH') query.set('source_bars', '1')
    paths.push('/pine-data/' + encodeURIComponent(ticker) + '?' + query)
  }
}
process.stdout.write(JSON.stringify([...new Set(paths)]) + '\n')
