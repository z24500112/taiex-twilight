// TradingView's Style and Visibility tabs of an indicator's settings. Vela's
// dialog groups inputs by their `tab`, so each plot's visibility, color and
// width, and the timeframe units the indicator shows on, are offered as
// settings-only inputs in those tabs. They never reach the Pine script: the
// engine applies them to the model it hands to the chart.
import type { InputSchema, InputValue, IndicatorModel, SeriesSpec } from '@luxalgo/vela'

export const styleTab = '樣式'
export const visibilityTab = '可見性'
const prefix = '__pine_style_'
const units: readonly (readonly [string, string, RegExp])[] = [
  ['minutes', '分鐘', /^\d+$/], ['hours', '小時', /^\d+$/], ['days', '日', /D$/], ['weeks', '週', /W$/], ['months', '月', /M$/]]

const styleKey = (index: number, field: 'visible' | 'color' | 'width') => `${prefix}${index}_${field}`
const unitKey = (unit: string) => `${prefix}show_${unit}`

/** Whether an input key is a settings-only style or visibility input. */
export function isStyleInput(key: string) { return key.startsWith(prefix) }

/** The script's own inputs, without the style and visibility settings. */
export function scriptInputs(values: Record<string, InputValue> | undefined) {
  if (!values) return values
  return Object.fromEntries(Object.entries(values).filter(([key]) => !isStyleInput(key)))
}

/** The style and visibility settings among the inputs. */
export function styleInputs(values: Record<string, InputValue> | undefined) {
  return Object.fromEntries(Object.entries(values ?? {}).filter(([key]) => isStyleInput(key)))
}

function timeframeUnit(timeframe: string) {
  // A minute chart over an hour (60, 120, 240) is TradingView's hour unit.
  if (/^\d+$/.test(timeframe)) return Number(timeframe) % 60 === 0 ? 'hours' : 'minutes'
  return units.find(([, , pattern]) => pattern.test(timeframe))?.[0]
}

function seriesColor(series: SeriesSpec) {
  return 'style' in series && series.style && 'color' in series.style && typeof series.style.color === 'string' ? series.style.color : undefined
}

function seriesWidth(series: SeriesSpec) {
  return 'style' in series && series.style && 'width' in series.style && typeof series.style.width === 'number' ? series.style.width : undefined
}

/** The model with the settings applied and their inputs listed in the Style
 *  and Visibility tabs. */
export function withStyleSettings(model: IndicatorModel, settings: Record<string, InputValue>, timeframe: string): IndicatorModel {
  const inputs: InputSchema[] = []
  const values: Record<string, InputValue> = {}
  const unit = timeframeUnit(timeframe)
  const shown = unit === undefined || settings[unitKey(unit)] !== false
  const series = model.series.map((spec, index) => {
    // The price of an hline that a fill spans is no plot of its own.
    if ((spec as { pineFillEndpoint?: boolean }).pineFillEndpoint) return spec
    // An untitled plot is "#<n>" to the engine; TradingView names it 繪圖.
    const named = String(spec.displayTitle ?? spec.title ?? '')
    const title = named === '' || /^#\d+$/.test(named) ? '繪圖' : named
    const line = `style-${index}`
    inputs.push({ key: styleKey(index, 'visible'), title, type: 'bool', defval: true, tab: styleTab, inline: line })
    values[styleKey(index, 'visible')] = settings[styleKey(index, 'visible')] ?? true
    const color = seriesColor(spec), width = seriesWidth(spec)
    if (color !== undefined) {
      inputs.push({ key: styleKey(index, 'color'), title: '顏色', type: 'color', defval: color, tab: styleTab, inline: line })
      values[styleKey(index, 'color')] = settings[styleKey(index, 'color')] ?? color
    }
    if (width !== undefined) {
      inputs.push({ key: styleKey(index, 'width'), title: '粗細', type: 'int', defval: width, min: 1, max: 4, tab: styleTab, inline: line })
      values[styleKey(index, 'width')] = settings[styleKey(index, 'width')] ?? width
    }
    let next = spec
    const visible = settings[styleKey(index, 'visible')]
    if (visible === false || !shown) next = { ...next, visible: false, display: undefined }
    const chosenColor = settings[styleKey(index, 'color')], chosenWidth = settings[styleKey(index, 'width')]
    if ('style' in next && next.style && (typeof chosenColor === 'string' || typeof chosenWidth === 'number')) {
      const style = { ...next.style } as Record<string, unknown>
      if (typeof chosenColor === 'string' && color !== undefined) style.color = chosenColor
      if (typeof chosenWidth === 'number' && width !== undefined) style.width = chosenWidth
      next = { ...next, style } as SeriesSpec
      // Bars painted in the plot's own color follow the chosen one.
      if (typeof chosenColor === 'string' && 'points' in next)
        next = { ...next, points: next.points.map(point => point.color === color ? { ...point, color: chosenColor } : point) } as SeriesSpec
    }
    return next
  })
  for (const [id, label] of units) {
    inputs.push({ key: unitKey(id), title: label, type: 'bool', defval: true, tab: visibilityTab })
    values[unitKey(id)] = settings[unitKey(id)] ?? true
  }
  const listed = { ...model, series, inputs: [...model.inputs, ...inputs], inputValues: { ...model.inputValues, ...values } }
  // Off its timeframes the whole indicator hides, as in TradingView.
  return shown ? listed : { ...listed, fills: [], backgrounds: [], priceLines: [], lines: [], boxes: [], labels: [], polylines: [], linefills: [], tables: [], barColors: undefined }
}
