import test from 'node:test'
import assert from 'node:assert/strict'
import {holderView, lots, marginFormula, marginSummary, percent, signedLots, tone} from '../src/workbench-chips.ts'

// 6182 (合晶) on 2026-12-08.
const day = {margin: 31755, margin_buy: 246, margin_sell: 529, margin_cash_repayment: 53, margin_yesterday: 32091, margin_limit: 159951, issued: 639804347}

test('margin purchases: buy - cash repayment - sell is the change', () => {
  const m = marginSummary(day)
  assert.equal(m.flow, -336)
  assert.equal(m.difference, -336)
  assert.equal(m.consistent, true)
  assert.equal(marginFormula(m), '246 − 53 − 529 ＝ -336')
  assert.equal(percent(m.ratio), '4.96%')
  assert.equal(percent(m.usage), '19.85%')
})

test('an adjusted balance is told apart from the day\'s trading', () => {
  const m = marginSummary({...day, margin_yesterday: 32000})
  assert.equal(m.consistent, false)
  assert.equal(m.flow, -336)
  assert.equal(m.difference, -245)
})

test('missing values are not shown as zero', () => {
  const m = marginSummary({margin: 10})
  assert.equal(m.flow, null)
  assert.equal(m.ratio, null)
  assert.equal(m.usage, null)
  assert.equal(m.consistent, true)
  assert.equal(marginFormula(m), '—')
  assert.equal(marginSummary(undefined).balance, undefined)
  assert.equal(lots(null), '—')
  assert.equal(signedLots(undefined), '—')
  assert.equal(percent(null), '—')
})

test('lots are whole numbers with a sign on changes', () => {
  assert.equal(lots(151807.839), '151,808')
  assert.equal(signedLots(9384.8), '+9,385')
  assert.equal(signedLots(-1778), '-1,778')
  assert.equal(signedLots(0.2), '0')
  assert.equal(tone(798), 'up')
  assert.equal(tone(-0.4), '')
  assert.equal(tone(-839), 'down')
})

test('the holder table reads against the site\'s or the 籌碼K線 app\'s share count', () => {
  // 3324 (雙鴻) on 2026-12-09: the 12/04 holder table, and the 11/27 one rounded.
  const point = {issued: 93773416, shares_date: '2026-12-04', categories: [{id: 'other', balance_lots: 41940}],
    app: {issued: 93800000, shares_date: '2026-11-27', categories: [{id: 'other', balance_lots: 41967}]}}
  assert.deepEqual(holderView(point, 'site'), {issued: 93773416, shares_date: '2026-12-04', categories: [{id: 'other', balance_lots: 41940}]})
  assert.deepEqual(holderView(point, 'app'), {issued: 93800000, shares_date: '2026-11-27', categories: [{id: 'other', balance_lots: 41967}]})
  // A response without the app's table falls back to the site's.
  assert.equal(holderView({...point, app: undefined}, 'app').issued, 93773416)
})
