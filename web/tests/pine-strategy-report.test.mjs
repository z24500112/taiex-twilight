import test from 'node:test'
import assert from 'node:assert/strict'
import { equityCurve, settingRows, settingText, strategyProperties } from '../src/pine-strategy-report.ts'

const trade = (pnl, exit) => ({ id: 'L', side: 'long', qty: 1, entry: { id: 'L', time: exit - 1, price: 1 }, exit: exit == null ? undefined : { id: 'X', time: exit, price: 1 },
  pnl, commission: 0, maxRunup: 0, maxDrawdown: 0 })

test('the equity curve adds each closed trade to the initial capital and tracks the drawdown', () => {
  const points = equityCurve([trade(100, 10), trade(-150, 20), trade(80, 30), trade(5, null)], 1000)
  assert.deepEqual(points.map(point => [point.trade, point.equity, point.drawdown]), [[0, 1000, 0], [1, 1100, 0], [2, 950, -150], [3, 1030, -70]])
  assert.deepEqual(points.map(point => point.time), [9, 10, 20, 30])
  assert.deepEqual(equityCurve([], 500), [{ trade: 0, time: 0, equity: 500, drawdown: 0 }])
})

test('the properties list each setting with the value the run used', () => {
  const schema = [{ key: 'initial_capital', title: '初始資金', type: 'float', defval: 1000000 },
    { key: 'default_qty_type', title: '訂單大小類型', type: 'string', defval: 'percent_of_equity', options: ['fixed', 'cash_per_order', 'percent_of_equity'] },
    { key: 'process_orders_on_close', title: '於 K 棒收盤時成交', type: 'bool', defval: false },
    { key: '__pine_style_0_color', title: '顏色', type: 'color', defval: '#fff' }]
  assert.deepEqual(settingRows(schema, { initial_capital: 50000, process_orders_on_close: true }, key => key.startsWith('__pine_style_')), [
    ['初始資金', '50,000'], ['訂單大小類型', '權益百分比'], ['於 K 棒收盤時成交', '開啟']])
  assert.equal(settingText({ type: 'float' }, Number.NaN), '—')
  assert.equal(settingText({ type: 'string' }, 'strategy.commission.percent'), '百分比')
})

test('the Properties tab lists the strategy properties in TradingView order', () => {
  const schema = ['max_lines_count', 'pyramiding', 'overlay', 'commission_value', 'initial_capital'].map(key => ({ key, title: key, type: 'int', defval: 0 }))
  assert.deepEqual(strategyProperties(schema).map(input => input.key), ['initial_capital', 'pyramiding', 'commission_value'])
})
