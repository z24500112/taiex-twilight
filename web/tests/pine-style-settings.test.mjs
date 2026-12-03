import test from 'node:test'
import assert from 'node:assert/strict'
import { isStyleInput, scriptInputs, styleInputs, styleTab, visibilityTab, withStyleSettings } from '../src/pine-style-settings.ts'

const model = () => ({
  id: 'ma', title: 'MA', overlay: true, paneHint: 'price', inputs: [{ key: 'length', title: '期數', type: 'int', defval: 20 }],
  inputValues: { length: 20 }, fills: [{ id: 'f' }], backgrounds: [], priceLines: [], tables: [{ id: 't' }],
  series: [
    { id: 's0', title: '#0', paneId: 'price', kind: 'line', style: { color: '#FF9800', width: 2, lineStyle: 'solid' },
      points: [{ time: 1, value: 1 }, { time: 2, value: 2, color: '#FF9800' }, { time: 3, value: 3, color: '#2962FF' }] },
    { id: 's1', title: 'Upper', paneId: 'price', kind: 'line', style: { color: '#2962FF', width: 1, lineStyle: 'solid' }, points: [] },
  ],
})

test('the Style and Visibility tabs list each plot and timeframe unit', () => {
  const styled = withStyleSettings(model(), {}, '1D')
  const style = styled.inputs.filter(input => input.tab === styleTab)
  assert.deepEqual(style.map(input => [input.title, input.type, input.defval]), [
    ['繪圖', 'bool', true], ['顏色', 'color', '#FF9800'], ['粗細', 'int', 2], ['Upper', 'bool', true], ['顏色', 'color', '#2962FF'], ['粗細', 'int', 1]])
  assert.deepEqual(styled.inputs.filter(input => input.tab === visibilityTab).map(input => input.title), ['分鐘', '小時', '日', '週', '月'])
  assert.equal(styled.inputs[0].key, 'length')
  assert.deepEqual(styled.series, model().series)
})

test('the settings hide, recolor and resize plots without touching the script inputs', () => {
  const keys = withStyleSettings(model(), {}, '1D').inputs.map(input => input.key).filter(isStyleInput)
  const [visible0, color0, width0, visible1] = keys
  const styled = withStyleSettings(model(), { [color0]: '#00FF00', [width0]: 3, [visible1]: false }, '1D')
  assert.equal(styled.series[0].style.color, '#00FF00')
  assert.equal(styled.series[0].style.width, 3)
  assert.deepEqual(styled.series[0].points.map(point => point.color), [undefined, '#00FF00', '#2962FF'])
  assert.equal(styled.series[1].visible, false)
  assert.equal(styled.series[0].visible, undefined)
  assert.equal(withStyleSettings(model(), { [visible0]: false }, '1D').series[0].visible, false)
  const all = { length: 14, [color0]: '#00FF00' }
  assert.deepEqual(scriptInputs(all), { length: 14 })
  assert.deepEqual(styleInputs(all), { [color0]: '#00FF00' })
})

test('an indicator hidden on a timeframe unit hides everything it draws there', () => {
  const minutes = withStyleSettings(model(), {}, '1D').inputs.find(input => input.title === '分鐘').key
  const hours = withStyleSettings(model(), {}, '1D').inputs.find(input => input.title === '小時').key
  const onMinutes = withStyleSettings(model(), { [minutes]: false }, '5')
  assert.ok(onMinutes.series.every(series => series.visible === false))
  assert.deepEqual([onMinutes.fills, onMinutes.tables], [[], []])
  assert.equal(withStyleSettings(model(), { [minutes]: false }, '1D').series[0].visible, undefined)
  // A 60-minute chart is TradingView's hour unit.
  assert.ok(withStyleSettings(model(), { [hours]: false }, '60').series.every(series => series.visible === false))
  assert.equal(withStyleSettings(model(), { [hours]: false }, '15').series[0].visible, undefined)
})
