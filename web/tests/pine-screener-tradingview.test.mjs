import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {formatScreenValue} from '../src/pine-screener.ts'

// Phase D of web/pine-screener.md: the site's scans of TW50 on 2026-12-04
// (testdata/pine-site-taiwan-v6-screener-20261204-runs.json) against
// TradingView's Pine Screener scans of the same scripts, cell by cell, as the
// site's table writes each value.
const testdata = file => JSON.parse(readFileSync(new URL('../../testdata/'+file, import.meta.url), 'utf8'))
const site = testdata('pine-site-taiwan-v6-screener-20261204-runs.json')

// The cells that still differ, all pending in web/pine-screener.md: three
// rights issues TradingView adjusts and the site does not (1605 2025-06-04,
// 3037 2025-11-14, 2890 2026-10-07), and stock dividend ratios a hair off
// TradingView's in the fourth decimal.
const pending = new Set([
  '77 2890 rsi length',
  ...['2024-12','2025-03','2025-06'].flatMap(month => [`78 1605 ${month}`, `78 3037 ${month}`]), '78 3037 2025-09',
  ...['2024-12','2025-03','2025-06','2025-09','2025-12','2026-03','2026-06','2026-08','2026-09'].map(month => `78 2890 ${month}`),
  '78 2884 2024-12','78 2884 2025-03','78 2884 2025-06','78 2892 2024-12','78 2892 2025-03',
  '78 2801 2025-03','78 2801 2025-06','78 2801 2025-09','78 5880 2026-03',
])

test('the default columns are the ones TradingView listed', () => {
  // The first ten outputs whose display includes display.pine_screener.
  const run = site.runs.find(run => run.program === 'pine-tv-taiwan-v6-screener-20261206.pine')
  const plots = run.rows.find(row => row.plots).plots
  assert.deepEqual(plots.filter(plot => plot.screener).slice(0, 10).map(plot => plot.title),
    testdata(run.tradingview).header.slice(1).filter(Boolean))
})

test('the site scans read as TradingView scanned the same scripts', () => {
  let compared = 0
  const differing = []
  for (const run of site.runs) {
    const tv = testdata(run.tradingview)
    const rows = new Map(run.rows.map(row => [row.symbol, row]))
    assert.equal(rows.size, tv.rows.length)
    for (const captured of tv.rows) {
      const cells = Array.isArray(captured) ? captured : captured.cells
      const symbol = cells[0].split(' ')[0], mine = rows.get(symbol)
      assert.ok(mine, symbol)
      // TradingView lists a stock its script failed on with an error mark and
      // every cell blank; the site keeps the diagnostic.
      if (captured.error || cells.slice(1).every(cell => cell === '—' || cell === '')) {
        assert.equal(mine.status, 'unknown', symbol)
        assert.match(mine.error, /Error on bar 499: probe error on 2330/)
        continue
      }
      assert.equal(mine.status, 'matched', symbol)
      tv.header.forEach((title, i) => {
        if (!i || !title) return
        const plot = mine.plots.find(p => p.title === title)
        assert.ok(plot, title)
        compared++
        if (formatScreenValue(plot.value, plot) !== cells[i]) differing.push(`${run.run} ${symbol} ${title}`)
      })
    }
  }
  assert.equal(compared, 1686)
  assert.deepEqual(differing.sort(), [...pending].sort())
})
