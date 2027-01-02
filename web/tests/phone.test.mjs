import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { layersToClose, phoneHeights, phoneLots, phoneMode, phonePanels, minutePanels, phoneQueries, phoneTurns } from '../src/phone.ts'
import { wideCell } from '../src/phone-tables.ts'
import { pinchWindow } from '../src/chart-navigation.ts'
import { phoneIntradayLayout } from '../src/intraday-layout.ts'

test('a phone upright, on its side, and neither', () => {
  assert.equal(phoneMode(true, false), 'portrait')
  assert.equal(phoneMode(false, true), 'landscape')
  // A small phone on its side is as narrow as another one upright.
  assert.equal(phoneMode(true, true), 'landscape')
  assert.equal(phoneMode(false, false), null)
  assert.match(phoneQueries.landscape, /pointer: coarse/)
})

test('the charts share the height there is, and are seen at once', () => {
  for (let room = 480; room < 900; room += 7) for (const [chart, beside] of [['day', 158], ['minute', 176]]) {
    const { price, volume, panel } = phoneHeights(room, 'portrait', chart)
    if (room - beside >= 330 && room - beside <= 700) assert.ok(Math.abs(price + volume + panel + beside - room) <= 2, `${chart} ${room}`)
    assert.ok(price > volume * 3 && price > panel * 2 && price >= 190, `${chart} ${room}: ${price}`)
  }
  // The heights of an iPhone 17 Pro on its side, and of a smaller one.
  for (const room of [250, 300, 360]) for (const chart of ['day', 'minute', 'line']) {
    const h = phoneHeights(room, 'landscape', chart), all = h.price + h.volume + h.panel + 26 + (chart === 'day' ? 0 : 18)
    assert.ok(all <= room + 2, `${chart} ${room}: ${all}`)
  }
  assert.equal(phoneHeights(600, 'portrait', 'line').panel, 0)
})

test('the minutes: the volume is below the candles and above the times', () => {
  const l = phoneIntradayLayout(260, 70, { left: 6, right: 48 })
  assert.ok(l.priceTop + l.priceHeight < l.volumeTop && l.volumeTop + l.volumeHeight <= l.height - 14)
  assert.equal(phoneIntradayLayout(200, 0, { left: 6, right: 48 }).volumeHeight, 0)
})

test('two fingers keep what is between them', () => {
  const view = { start: 100, count: 60, total: 400 }
  assert.deepEqual(pinchWindow(view, .5, .5, 1), view)
  // Twice as far apart: half the candles, around the same one.
  assert.deepEqual(pinchWindow(view, .5, .5, 2), { start: 115, count: 30, total: 400 })
  assert.deepEqual(pinchWindow(view, .5, .5, .5), { start: 70, count: 120, total: 400 })
  // Moved together they go through the days.
  assert.equal(pinchWindow(view, .5, .75, 1).start, 85)
  // Never fewer than ten candles, more than there are, or past either end.
  assert.equal(pinchWindow(view, .5, .5, 100).count, 10)
  assert.deepEqual(pinchWindow(view, .5, .5, .01), { start: 0, count: 400, total: 400 })
  assert.equal(pinchWindow({ start: 340, count: 60, total: 400 }, .9, .1, 1).start, 340)
  assert.deepEqual(pinchWindow({ start: 0, count: 4, total: 4 }, .5, .5, 3), { start: 0, count: 4, total: 4 })
})

test('lots to the share only where there are few', () => {
  assert.equal(phoneLots(35_123_456), '35,123')
  assert.equal(phoneLots(3_700), '3.7')
  assert.equal(phoneLots(0), '0')
  for (const none of [null, undefined, NaN, -1]) assert.equal(phoneLots(none), '—')
})

test('the minute candles have the panels they can have', () => {
  assert.deepEqual(minutePanels.map(([id]) => id), ['bandwidth', 'kd', 'macd', 'all'])
  assert.equal(new Set(phonePanels.map(([id]) => id)).size, 12)
})

test('a phone is turned at once; a window drawn narrow waits for the next page', () => {
  assert.equal(phoneTurns('portrait', 'landscape'), true)
  assert.equal(phoneTurns('landscape', 'portrait'), true)
  assert.equal(phoneTurns(null, 'portrait'), false)
  assert.equal(phoneTurns('portrait', null), false)
  assert.equal(phoneTurns('portrait', 'portrait'), false)
})

test("the phone's rules are a phone's alone: the computer's pages have none of them", () => {
  const css = readFileSync(new URL('../src/phone.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  // The classes only the phone's own parts have.
  const own = /^(:root\[data-phone\]|:where\(:root\[data-phone\] |\.phone-|\.pine-phone-|\.stock-card|\.screener-step-toggle)/
  const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap(([, s]) => { const out = []; let depth = 0, at = ''; for (const c of s) { if (c === '(') depth++; if (c === ')') depth--; if (c === ',' && !depth) { out.push(at); at = '' } else at += c } return [...out, at] }).map(s => s.trim()).filter(Boolean)
  assert.ok(selectors.length > 150)
  for (const s of selectors) assert.match(s, own)
})

test('the way back closes what was opened last, and leaves what is another step of the history', () => {
  assert.equal(layersToClose(3, { run: 'a', layer: 2 }, 'a'), 1)
  // A report of 回測結果 has a step of its own above the same layers.
  assert.equal(layersToClose(2, { run: 'a', layer: 2 }, 'a'), 0)
  // Several steps at once, from the browser's own list.
  assert.equal(layersToClose(3, { run: 'a', layer: 0 }, 'a'), 3)
  // A place from before the page was read again, or from before the site.
  assert.equal(layersToClose(2, { run: 'b', layer: 5 }, 'a'), 1)
  assert.equal(layersToClose(2, null, 'a'), 1)
  assert.equal(layersToClose(0, null, 'a'), 0)
})

test("a card's cell has the whole width when it says much, or holds several things to press", () => {
  assert.equal(wideCell(['2026-11-05', '訊號 2026-11-04'], 0), false)
  assert.equal(wideCell(['短線', '2026-06-16～2027-01-01'], 0), false)
  assert.equal(wideCell(['等待 1 個資料補抓工作；缺漏明細見回測報告'], 0), true)
  assert.equal(wideCell(['結果'], 3), true)
  assert.equal(wideCell([], 0), false)
})
