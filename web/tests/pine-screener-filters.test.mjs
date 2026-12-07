import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {defaultColumns,filterTemplates,formatScreenValue,passes,screenCSV,screenColumns,screenRows,sortScreenRows} from '../src/pine-screener.ts'

// The probe of 2026-12-07 (testdata/pine-tv-taiwan-v6-screener-filters-20261207.pine)
// gives each TW50 stock one of seven cases from its code; its six TradingView
// scans show which cases each filter keeps.
const testdata = file => JSON.parse(readFileSync(new URL('../../testdata/'+file, import.meta.url), 'utf8'))
const index = testdata('pine-tv-taiwan-v6-screener-filters-20261207.json')
const scanned = id => index.scans.find(scan => scan.id === id)
const patterns = [[1,-1],[0,-1],[1,0],[1,1],[-1,1],[1,null],[null,-1]]
function probeRow(symbol, close) {
  const k = Number(symbol) % 7, [value, previous] = patterns[k]
  const plot = (id, title, value, previous) => ({id, title, screener: true, value, previous})
  if (symbol === '2330') return {symbol, name: symbol, market: 'twse', status: 'unknown', error: 'probe error on 2330'}
  return {symbol, name: symbol, market: 'twse', status: 'matched',
    bar: {time: 0, open: close, high: close, low: close, close, volume: 1}, previous_bar: {time: 0, open: close, high: close, low: close, close, volume: 1},
    plots: [plot('plot_0','pattern',value,previous), plot('plot_1','case',k,k), plot('plot_2','ratio',close*(1+k/100),close*(1+k/100)),
      plot('plot_3','always na',null,null), plot('plot_4','na last',null,1), plot('plot_5','length input',3,3), plot('plot_6','sma length',close,close)],
    alerts: []}
}
// Prices like the TW50's, to show the percentage ends hold whatever the price.
const prices = [24.7, 79.49, 1260, 0.3, 4646.25, 17.4, 223, 31.43]
const rows = scanned('tw50-1d').symbols.map((symbol, i) => probeRow(symbol, prices[i % prices.length]))
const kept = filter => screenRows(rows, [filter]).map(row => row.symbol)

test('the crossing filters keep the stocks TradingView kept', () => {
  assert.deepEqual(kept({kind:'plot',plot:'plot_0',operator:'crosses_up',operand:{kind:'value',value:0}}), scanned('tw50-1d-crosses-up').symbols)
  assert.deepEqual(kept({kind:'plot',plot:'plot_0',operator:'crosses',operand:{kind:'value',value:0}}), scanned('tw50-1d-crosses').symbols)
})

test('a percentage range counts both ends, and na fails every comparison', () => {
  assert.deepEqual(kept({kind:'plot',plot:'plot_2',operator:'above_pct',operand:{kind:'close'},range:[0,3]}), scanned('tw50-1d-above-pct-0-3').symbols)
  assert.deepEqual(kept({kind:'plot',plot:'plot_4',operator:'above',operand:{kind:'value',value:0}}), scanned('tw50-1d-na-above').symbols)
  // Failed stocks stay in every result.
  assert.deepEqual(kept({kind:'plot',plot:'plot_3',operator:'below',operand:{kind:'value',value:1e9}}), ['2330'])
})

test('other operators compare the last value', () => {
  const row = probeRow('2002', 10)
  const check = (operator, operand, extra={}) => passes(row, {kind:'plot',plot:'plot_0',operator,operand,...extra})
  assert.equal(check('above_or_equal',{kind:'value',value:1}), true)
  assert.equal(check('equal',{kind:'value',value:1}), true)
  assert.equal(check('between',{kind:'value',value:0},{upper:2}), true)
  assert.equal(check('outside',{kind:'value',value:0},{upper:2}), false)
  assert.equal(check('crosses_down',{kind:'value',value:0}), false)
  assert.equal(check('above',{kind:'plot',id:'plot_1'}), true)
  assert.equal(passes({...row,alerts:[{title:'Up',value:true,previous:false}]},{kind:'alert',alert:'Up'}), true)
})

test('columns, templates and numbers follow the Pine Screener', () => {
  const plots = Array.from({length:12},(_,i)=>({id:'plot_'+i,title:'p'+i,screener:i!==1,value:i,previous:i}))
  const {columns,alerts} = screenColumns([{symbol:'1',name:'',market:'',status:'matched',plots,alerts:[{title:'A'},{title:'B'},{title:'C'}]}])
  assert.deepEqual(defaultColumns(columns), ['plot_0','plot_2','plot_3','plot_4','plot_5','plot_6','plot_7','plot_8','plot_9','plot_10'])
  assert.deepEqual(filterTemplates(columns, alerts), {plots: plots.slice(0,10).map(p=>p.id), alerts: ['A','B']})
  // Measured on 2026-12-06: 977.00, 1,200.00, 8.2333, 21.87 M, 814.08 K; −1.00 and — on 2026-12-07.
  assert.equal(formatScreenValue(977, {}), '977.00')
  assert.equal(formatScreenValue(1200, {}), '1,200.00')
  assert.equal(formatScreenValue(8.23333, {precision:4}), '8.2333')
  assert.equal(formatScreenValue(21_870_000, {format:'volume'}), '21.87 M')
  assert.equal(formatScreenValue(814_080, {format:'volume'}), '814.08 K')
  // Trailing zeros go, as in 14.5 M (2002) and 3.2 M (2379) on 2026-12-06.
  assert.equal(formatScreenValue(14_499_711, {format:'volume'}), '14.5 M')
  assert.equal(formatScreenValue(3_000_000, {format:'volume'}), '3 M')
  assert.equal(formatScreenValue(-1, {}), '\u22121.00')
  assert.equal(formatScreenValue(null, {}), '—')
})

test('sorting keeps missing values last and the CSV is safe in a spreadsheet', () => {
  const sorted = sortScreenRows(rows, 'plot_0', true).map(row => row.plots?.[0].value ?? 'x')
  assert.deepEqual(sorted.slice(0, 2), [1, 1])
  assert.equal(sorted.at(-1), 'x')
  const csv = screenCSV([{symbol:'2330',name:'=cmd',market:'twse',status:'matched',plots:[{id:'a',title:'a',screener:true,value:-1.5,previous:null}]}],
    [{id:'a',title:'a',screener:true}])
  assert.equal(csv, '\uFEFF代號,名稱,a,錯誤\r\n2330,\'=cmd,-1.5,\r\n')
})
