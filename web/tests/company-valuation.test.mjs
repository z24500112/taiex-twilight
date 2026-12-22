import test from 'node:test'
import assert from 'node:assert/strict'
import {assumptionsOf, chainGroups, epsText, estimateMonths, latestTarget, periodShort, periodText, position, priceText, profileRows, revalue, riverLines, shareText, signedShare, surveyHistory, timesText, websiteOf} from '../src/company-valuation.ts'

const method = (low, mid, high, weight, more = {}) => ({prices: {low, mid, high}, multiples: {low: 10, mid: 15, high: 20}, base: 10, current: 16, weeks: 200, weight, ...more})
const report = () => ({
  date: '2026-12-21', price_date: '2026-12-21', close: 160, earnings: null, revenue: [], estimate: null, trials: [], trial_error: null,
  forward: {eps: 10.004, source: 'site', consensus: null, surveyed_weeks: 0}, surveys: [], surveys_stale: false, character: null,
  pe: method(100.04, 150.06, 200.08, 0.6), pb: method(90, 120, 150, 0, {multiples: {low: 1, mid: 1.2, high: 1.5}, base: 100}),
  yield: method(100, 125, 200, 0.4, {multiples: {low: 0.025, mid: 0.04, high: 0.05}, base: 5, current: 5 / 160}),
  range: {low: 100.024, mid: 140.036, high: 200.048}, position: 'high', version: '1',
  bands: [{date: '2026-12-04', close: 150, eps: null, book: 100}, {date: '2026-12-11', close: 155, eps: -1, book: 101}, {date: '2026-12-18', close: 160, eps: 10, book: 102}], pe_bands: [10, 15, 20], pb_bands: null,
})
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} 應為 ${b}`)

test('untouched assumptions give the report back, unrounded', () => {
  const r = report(), v = revalue(r, assumptionsOf(r))
  assert.equal(assumptionsOf(r).eps, '10')   // shown to two decimals
  close(v.range.low, r.range.low); close(v.range.mid, r.range.mid); close(v.range.high, r.range.high)
  assert.equal(v.position, 'high'); assert.equal(v.error, '')
  close(v.pe.base, 10.004)
})

test('the earnings move the price/earnings prices and the dividend', () => {
  const r = report(), v = revalue(r, {...assumptionsOf(r), eps: '20.008'})
  close(v.pe.prices.mid, 15 * 20.008); close(v.pe.current, 160 / 20.008)
  close(v.yield.base, 10); close(v.yield.prices.low, 200)
  assert.deepEqual(v.pb.prices, r.pb.prices)
  assert.equal(v.position, 'below')
  // A loss has no price/earnings and no dividend: nothing is left to weigh.
  const loss = revalue(r, {...assumptionsOf(r), eps: '-1'})
  assert.equal(loss.pe.prices, null); assert.equal(loss.yield.prices, null); assert.equal(loss.range, null)
  assert.match(loss.error, /權重/)
  close(revalue(r, {...assumptionsOf(r), eps: '-1', pb: '100'}).range.mid, 120)
})

test('multiples and weights', () => {
  const r = report(), own = assumptionsOf(r)
  close(revalue(r, {...own, mid: '16', pe: '100', yield: '0'}).range.mid, 16 * 10.004)
  const mixed = revalue(r, {...own, pe: '1', pb: '1', yield: '2'})   // weights need not add up to 100
  close(mixed.pe.weight, 0.25); close(mixed.yield.weight, 0.5)
  assert.match(revalue(r, {...own, low: '16'}).error, /由小到大/)
  assert.match(revalue(r, {...own, pb: '-5'}).error, /權重/)
  assert.match(revalue(r, {...own, eps: '1e'}).error, /數字/)
  assert.match(revalue(r, {...own, pe: '0', yield: '0'}).error, /至少一種/)
  assert.deepEqual(revalue(r, {...own, low: '16'}).range, r.range)   // a mistake keeps the report's range
})

test('position and texts', () => {
  const range = {low: 100, mid: 150, high: 200}
  assert.deepEqual([99, 100, 149, 150, 200, 201].map(v => position(v, range)), ['below', 'low', 'low', 'high', 'high', 'above'])
  assert.equal(position(0, range), undefined); assert.equal(position(10, null), undefined)
  assert.deepEqual([priceText(2195), priceText(129.5), priceText(48.9), priceText(null)], ['2,195', '129.5', '48.90', '—'])
  assert.deepEqual([epsText(1.5), shareText(0.1234), signedShare(-0.05), signedShare(0), signedShare(0.2, 0), timesText(9.876), timesText(22.34), timesText(8.8)], ['1.50', '12.3%', '−5.0%', '0.0%', '+20%', '9.88 倍', '22.3 倍', '8.80 倍'])
  assert.deepEqual([periodText('2026-09-30', 3), periodText('2026-06-30', 6), periodText('2025-12-31', 6), periodShort('2026-09-30', 3), periodShort('2025-12-31', 6)], ['2026 第 3 季', '2026 上半年', '2025 下半年', '26Q3', '25H2'])
  assert.equal(estimateMonths({periods: [1, 2]}), 6)
})

test('the river has gaps where no multiple can be drawn', () => {
  const river = riverLines(report(), 'pe')
  assert.deepEqual(river.lines, [[null, null, 100], [null, null, 150], [null, null, 200]])
  assert.deepEqual(riverLines(report(), 'pb').levels, [])
})

test('surveys in time, by the year they are about', () => {
  const detail = (eps, more = {}) => ({target_prior: null, target_high: null, target_low: null, ratings: null, revenue: null, eps, ...more})
  const r = {...report(), surveys: [
    {id: 3, date: '2026-12-01', kind: 'eps', analysts: 5, target: null, detail: detail([{year: 2026, median: 11}, {year: 2027, median: null}])},
    {id: 2, date: '2026-11-01', kind: 'target', analysts: 5, target: 180, detail: detail(null, {target_high: 200, target_low: 150})},
    {id: 1, date: '2026-10-01', kind: 'eps', analysts: 5, target: 170, detail: detail([{year: 2026, median: 10}, {year: 2027, median: 12}])}]}
  const h = surveyHistory(r)
  assert.deepEqual(h.years, [{year: 2026, points: [{date: '2026-10-01', value: 10}, {date: '2026-12-01', value: 11}]}, {year: 2027, points: [{date: '2026-10-01', value: 12}]}])
  assert.deepEqual(h.targets.map(t => t.value), [170, 180])
  assert.equal(latestTarget(r).id, 2)
})

test('the profile shows what the company states, and links only a web address', () => {
  const profile = {name: '示範甲股份有限公司', market: 'tpex', data_date: '2026-12-21', founded_on: '1990-02-03', listed_on: null, par_value: '新台幣 10元', issued_shares: 123456789, business: '', business_at: null,
    details: {chairman: '甲', spokesman: '乙', spokesman_title: '副總', auditor: '示範事務所', auditor_1: '丙', auditor_2: '丁', website: 'www.example.com'}}
  const rows = Object.fromEntries(profileRows({industry: '電子零組件業', chains: ['示範鏈：示範類'], profile}, {listed_on: '2000-01-01', paid_capital: 1234567890}))
  assert.equal(rows['發言人'], '乙（副總）'); assert.equal(rows['簽證會計師'], '示範事務所（丙、丁）'); assert.equal(rows['上櫃日期'], '2000/01/01'); assert.equal(rows['已發行股數'], '123,457 張')
  assert.equal(rows['實收資本額'], '12.35 億元')
  assert.equal('總經理' in rows, false)
  assert.deepEqual(chainGroups(['甲：一', '甲：二、三', '乙', '丙：四']), [['甲', ['一', '二、三']], ['乙', []], ['丙', ['四']]])
  const site = website => websiteOf({...profile, details: {website}})
  assert.deepEqual([site('www.example.com'), site('https://example.com/tw'), site('javascript:alert(1)'), site('無網站'), site('')], ['https://www.example.com/', 'https://example.com/tw', '', '', ''])
})
