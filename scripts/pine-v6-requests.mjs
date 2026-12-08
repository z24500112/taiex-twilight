// The data requests with literal arguments that a native v6 probe makes, as
// the Pine runtime asks the stock page for them (web/src/pine-requests.ts):
// kind, ticker and field as the event arguments, period for financials, and
// the key of the site API path (web/src/pine-events.ts).
export function probeRequests(source, ticker) {
  const requests = []
  for (const [, field, period] of source.matchAll(/request\.financial\(syminfo\.tickerid, "([A-Z0-9_]+)", "([A-Z]+)"/g))
    requests.push({kind: 'financial', ticker, key: ticker.toUpperCase(), field, period})
  for (const [, kind, , field] of source.matchAll(/request\.(earnings|dividends|splits)\(syminfo\.tickerid, (earnings|dividends|splits)\.(\w+)/g))
    requests.push({kind, ticker, key: ticker.toUpperCase(), field})
  for (const [, from, to] of source.matchAll(/request\.currency_rate\("([A-Z]{3})", "([A-Z]{3})"/g))
    requests.push({kind: 'currency_rate', ticker: from, key: from, field: to})
  for (const [, country, field] of source.matchAll(/request\.economic\("([A-Z]+)", "([A-Z0-9]+)"/g))
    requests.push({kind: 'economic', ticker: country, key: country, field})
  for (const [, name, column] of source.matchAll(/request\.quandl\("([^"]+)", barmerge\.\w+, (\d+)/g))
    requests.push({kind: 'quandl', ticker: name, key: name, field: column})
  // dividends.future_* and earnings.future_* read the company's next event,
  // as the Pine runtime asks for it: ['forecast', symbol, 'dividends'].
  for (const [, field] of source.matchAll(/\b(dividends|earnings)\.future_\w+/g))
    requests.push({kind: 'forecast', ticker, key: ticker.toUpperCase(), field})
  // Pine Seeds read the site's own published sources (web/src/pine-events.ts).
  for (const [, from, symbol] of source.matchAll(/request\.seed\("([^"]+)", "([^"]+)"/g))
    requests.push({kind: 'seed', ticker: from, key: from, field: symbol})
  const seen = new Set()
  return requests.filter(r => { const id = [r.kind, r.ticker, r.field, r.period].join('|'); return !seen.has(id) && seen.add(id) })
}
