import test from 'node:test'
import assert from 'node:assert/strict'
import { legendArgs, withLegendPricescale } from '../src/pine-legend-args.ts'

// Each input as vela-pinets maps it, with the display pinets resolves.
const input = (key, type, defval, pineDisplay = 'all', extra = {}) => ({ key, title: key, type, defval, pineDisplay, ...extra })

test('the legend lists the inputs TradingView shows after the name', () => {
  // testdata/pine-tv-taiwan-v6-legend-inputs-20261204.pine on TWSE:2330 1D:
  // "LEG 20 1.5 abc B close 60 2317 0900-1330 1,000 向下 9 5 hl2".
  const inputs = [input('int', 'int', 20), input('float', 'float', 1.5), input('bool', 'bool', true, 'none'), input('str', 'string', 'abc'),
    input('opt', 'string', 'B', 'all', { options: ['A', 'B'] }), input('color', 'color', '#F23645', 'none'), input('src', 'source', 'close'),
    input('tf', 'timeframe', '60'), input('sym', 'symbol', 'TWSE:2317'), input('sess', 'session', '0900-1330'),
    input('price', 'price', 1000, 'all', { pinePricescale: 1 }), input('time', 'time', 1767571200000, 'none'), input('text', 'text_area', '多行', 'none'),
    input('enum', 'string', '向下'), input('none', 'int', 7, 'none'), input('dw', 'int', 8, 'data_window'), input('sl', 'int', 9, 'status_line'),
    input('plain', 'int', 5), input('plainsrc', 'source', 'hl2'), { key: '__pine_style_0_color', title: '顏色', type: 'color', defval: '#fff' }]
  assert.equal(legendArgs(inputs, {}), '20 1.5 abc B close 60 2317 0900-1330 1,000 向下 9 5 hl2')
})

test('the legend formats numbers and omits empty values as TradingView does', () => {
  // "FMT 12,345 12,345.678 0.000123 1,235 1D 3 open -2.5 6488 240 10,000,000".
  const inputs = [input('a', 'int', 12345), input('b', 'float', 12345.678), input('c', 'float', 0.000123),
    input('d', 'price', 1234.5678, 'all', { pinePricescale: 1 }), input('e', 'timeframe', ''), input('f', 'timeframe', '1D'), input('g', 'symbol', ''),
    input('h', 'string', ''), input('i', 'int', 3, 'all', { options: ['1', '3', '5'] }), input('j', 'source', 'open'), input('k', 'float', -2.5),
    input('l', 'symbol', 'TPEX:6488'), input('m', 'timeframe', '240'), input('n', 'float', 1e7)]
  assert.equal(legendArgs(inputs, {}), '12,345 12,345.678 0.000123 1,235 1D 3 open -2.5 6488 240 10,000,000')
})

test('the legend follows the current values and the chart price scale', () => {
  const inputs = [input('len', 'int', 20), input('level', 'price', 50)]
  assert.equal(legendArgs(inputs, { len: 1200, level: 52.35 }), '1,200 52.35')
  const priced = withLegendPricescale({ inputs }, 100).inputs
  assert.equal(legendArgs(priced, { level: 52.3 }), '20 52.30')
  assert.equal(withLegendPricescale({ inputs: [input('len', 'int', 20)] }, 100).inputs[0].pinePricescale, undefined)
})
