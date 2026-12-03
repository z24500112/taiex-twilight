import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {dailyTechnicalBars, defaultTechnical, hornReadout, technicalSeries} from '../src/technical.ts'

test('1802 daily P2 switches between 60 and 120 bars independently of the displayed bands', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../testdata/p2-horns-1802.json', import.meta.url)))
  const rows = fixture.bars.map(bar => Object.fromEntries(fixture.columns.map((key, i) => [key, bar[i]])))
  for (const settings of [defaultTechnical, {...defaultTechnical, bollPeriod:200, squeezeLookback:10}]) {
    const result = technicalSeries(dailyTechnicalBars(rows), settings)
    const extended = technicalSeries(dailyTechnicalBars(rows), {...settings, hornLookback:120})
    assert.deepEqual(['2026-10-06','2026-10-07','2026-10-08'].map(date => extended.get(date).horn),
      ['none','bull','bull'])
    assert.deepEqual(['2026-10-06','2026-10-07','2026-10-08'].map(date => result.get(date).horn),
      ['none','bull','none'])
  }
})

const wide = Array.from({length:60}, (_, i) => i % 2 === 0 ? 70 : 130)
const bars = values => values.map((close, key) => ({key:String(key), close, high:close, low:close}))
const lastHorn = input => [...technicalSeries(input).values()].at(-1).horn

test('P2 counts equal widths in the preceding 60, including the 20% boundary', () => {
  for (const [flatCount, expected] of [[19,null],[20,'bull'],[32,'bull'],[33,'none']]) {
    assert.equal(lastHorn(bars([...wide,...Array(flatCount).fill(100),110])), expected)
  }
})

test('P2 includes touches at either band even when both bands move in the same direction', () => {
  const prices = [...wide, 96, ...Array(16).fill(100), 105, 105, 105, 105]
  const up = [...technicalSeries(bars(prices)).values()]
  assert.ok(up.at(-1).lower > up.at(-2).lower)
  assert.equal(up.at(-1).upper, 105)
  assert.equal(up.at(-1).horn, 'bull')
  const down = [...technicalSeries(bars(prices.map(c => 200 - c))).values()]
  assert.ok(down.at(-1).upper < down.at(-2).upper)
  assert.equal(down.at(-1).lower, 95)
  assert.equal(down.at(-1).horn, 'bear')
})

test('P2 checks each bar and previews the live close without committing it', () => {
  const input = bars([...wide, ...Array(20).fill(100), 110, 120])
  const first = input.at(-2), second = input.at(-1)
  const history = input.slice(0,-2)
  assert.equal(technicalSeries(input).get(second.key).horn, 'bull')
  const live = {...first, forming:true}
  assert.equal(hornReadout(technicalSeries([...history, live]).get(first.key)), '布林多喇叭（未收盤）')
  assert.equal(lastHorn([...history, live, {...first, key:'updated', close:100, low:100, high:100}]), 'none')
  assert.equal(lastHorn([...history, {...first, skip:true}, second]), 'bull')
  for (const change of [{reset:true},{session:'afterhours'}]) {
    assert.equal(lastHorn([...history, {...first, ...change}]), null)
  }
})
