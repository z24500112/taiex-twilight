import { test } from 'node:test'
import assert from 'node:assert/strict'
import { areaChange, heatGroups, heatSummary, heatLayout, inYi, limitPrice, tileText, treemap } from '../src/heatmap.ts'
import { heatColor } from '../src/intraday.ts'

const row = (symbol, industry, value, change_rate, more = {}) => ({ symbol, name: symbol, kind: 'stock', market: 'twse', industry, value, change_rate, close: null, change: null,
  total_amount: value, total_volume: 1, market_value: null, ...more })

test('industries by size, the small stocks of each in one tile', () => {
  const rows = [row('a', '半導體業', 100, 2), row('b', '半導體業', 50, -1), row('c', '半導體業', 5, 10), row('d', '半導體業', 5, null), row('e', '航運業', 40, 0), row('f', '航運業', 1, 3)]
  const [chips, ships] = heatGroups(rows, 3)
  assert.deepEqual([chips.name, chips.value, chips.count, chips.up, chips.down], ['半導體業', 160, 4, 2, 1])
  assert.deepEqual(chips.shown.map(r => r.symbol), ['a', 'b'])
  assert.deepEqual(chips.rest, { count: 2, value: 10, change: 10 })
  assert.equal(chips.change, (200 - 50 + 50) / 155)
  // A lone small one is drawn itself; a searched one always is.
  assert.deepEqual([ships.shown.map(r => r.symbol), ships.rest], [['e', 'f'], null])
  assert.deepEqual(heatGroups(rows, 1, r => r.symbol === 'd')[0], { ...chips, shown: [rows[0], rows[3]], rest: { count: 2, value: 55, change: 0 } })
  assert.deepEqual(heatGroups(rows).flatMap(g => g.shown).length, 6)
  assert.equal(areaChange([row('x', 'y', 5, null)]), null)
})

test('limits follow the tick of the price they reach', () => {
  // 100 → 110 and 90.0; 9.5 → 10.45 at a tick of 0.05; 1,000 → 1,100 and 900.
  assert.deepEqual([[100, true], [100, false], [9.5, true], [1000, true], [1000, false], [51.3, true], [27.35, false]].map(([p, up]) => limitPrice(p, up)), [110, 90, 10.45, 1100, 900, 56.4, 24.65])
  const at = (close, change, more) => row('s', 'i', 10, change / (close - change) * 100, { close, change, ...more })
  const s = heatSummary([at(110, 10), at(90, -10), at(109.5, 9.5), at(110, 10, { market: 'emerging' }), at(100, 0, { source_time: '2026-12-23T13:30:00+08:00' }), row('n', 'i', 3, null, { source_time: '2026-12-23T09:01:00+08:00' })])
  assert.deepEqual(s, { up: 3, flat: 1, down: 1, limitUp: 1, limitDown: 1, amount: 53, at: '2026-12-23T13:30:00+08:00' })
})

test('tiles fill the map in proportion, none over another', () => {
  const values = [500, 300, 120, 80, 40, 30, 20, 9, 1, 0.01], box = { x: 10, y: 20, width: 800, height: 450 }
  const tiles = treemap(values, box), total = values.reduce((a, b) => a + b, 0)
  assert.equal(tiles.length, values.length)
  tiles.forEach((t, i) => {
    assert.ok(Math.abs(t.width * t.height - values[i] / total * 800 * 450) < 1e-6)
    assert.ok(t.x >= 10 - 1e-6 && t.y >= 20 - 1e-6 && t.x + t.width <= 810 + 1e-6 && t.y + t.height <= 470 + 1e-6)
    for (const o of tiles.slice(0, i)) assert.ok(Math.min(t.x + t.width, o.x + o.width) - Math.max(t.x, o.x) < 1e-6 || Math.min(t.y + t.height, o.y + o.height) - Math.max(t.y, o.y) < 1e-6)
  })
  assert.ok(tiles.slice(0, 5).every(t => Math.max(t.width / t.height, t.height / t.width) < 3))
  assert.deepEqual(treemap([], box), [])
  assert.deepEqual(treemap([1], { ...box, width: 0 }), [{ x: 10, y: 20, width: 0, height: 0 }])
})

test('an industry keeps room for its name, one that is open takes the map', () => {
  const rows = Array.from({ length: 40 }, (_, i) => row('s' + i, i % 2 ? '半導體業' : '航運業', 100 - i, 1))
  const groups = heatGroups(rows, 10), blocks = heatLayout(groups, 900, 600)
  assert.deepEqual(blocks.map(b => [b.group.name, b.header]), [['航運業', 22], ['半導體業', 22]])
  assert.ok(blocks.every(b => b.tiles.length === 6 && b.tiles.every(t => t.y >= 22 - 1e-6 && t.y + t.height <= b.height + 1e-6)))
  assert.equal(blocks[0].tiles[0].rest.count, 15)
  const [only] = heatLayout(heatGroups(rows), 900, 600, '半導體業')
  assert.deepEqual([only.width, only.height, only.header, only.tiles.length], [900, 600, 0, 20])
})

test('text only where a tile has room for it, and colours to the range picked', () => {
  assert.deepEqual(tileText('台積電', 300, 300), { font: 28, change: true })
  assert.deepEqual(tileText('台積電', 60, 40), { font: 15, change: true })
  assert.deepEqual(tileText('台積電', 40, 20), { font: 11, change: false })
  assert.deepEqual(tileText('台積電', 20, 20), { font: 0, change: false })
  assert.ok(tileText('元大台灣50正2', 90, 90).font < tileText('台積電', 90, 90).font)
  assert.equal(heatColor(3, 3), heatColor(10))
  assert.equal(heatColor(-7, 5), heatColor(-10))
  assert.notEqual(heatColor(1, 3), heatColor(1))
  assert.equal(heatColor(0, 3), heatColor(0))
  assert.equal(inYi(123456789000), '1,235 億')
  assert.equal(inYi(250000000), '2.5 億')
})
