// The input values TradingView's legend shows after an indicator's name, as
// the native probes in testdata/pine-tv-taiwan-v6-legend-inputs-20261204.json
// shows them: inputs whose `display` includes the status line, in declaration
// order. Bool, color, time and text-area inputs default to display.none, as
// do empty strings, timeframes and symbols; numbers use thousands separators,
// a price input the chart's price scale, and a symbol only its ticker.
import type { IndicatorModel, InputSchema, InputValue } from '@luxalgo/vela'

/** The `display` Pine declared for an input (pinets resolves the default for
 *  its type), and for a price input the chart's price scale. */
export type LegendInput = InputSchema & { pineDisplay?: string; pinePricescale?: number }

function numberText(value: number, decimals?: number) {
  if (!Number.isFinite(value)) return 'NaN'
  return value.toLocaleString('en-US', decimals === undefined ? { maximumFractionDigits: 10 } : { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

/** One input's text in the legend, or undefined when the legend omits it. */
export function legendArg(input: LegendInput, value: InputValue | undefined): string | undefined {
  if (input.pineDisplay !== 'all' && input.pineDisplay !== 'status_line') return undefined
  const current = value === undefined ? input.defval : value
  if (current === undefined || current === null || current === '') return undefined
  if (typeof current === 'number') {
    const decimals = input.type === 'price' && input.pinePricescale ? Math.max(0, Math.round(Math.log10(input.pinePricescale))) : undefined
    return numberText(current, decimals)
  }
  if (typeof current === 'boolean') return String(current)
  const text = String(current)
  if (input.type === 'symbol') return text.slice(text.lastIndexOf(':') + 1)
  return text
}

/** The legend's input values for an indicator, joined as TradingView spaces them. */
export function legendArgs(inputs: readonly InputSchema[], values: Record<string, InputValue>): string {
  return inputs.map(input => legendArg(input as LegendInput, values[input.key])).filter(text => text !== undefined).join(' ')
}

/** Show the input values after a legend row's title (Vela's legend calls this
 *  when a row is created, updated or its inputs change). */
export function stockLegendArgs(titleEl: HTMLElement, inputs: readonly InputSchema[], values: Record<string, InputValue>) {
  let argsEl = titleEl.nextElementSibling as HTMLElement | null
  if (!argsEl || argsEl.dataset.velaCtl !== 'pine-args') {
    argsEl = document.createElement('span')
    argsEl.dataset.velaCtl = 'pine-args'
    argsEl.style.cssText = 'margin-left:6px;font-weight:400;'
    titleEl.after(argsEl)
  }
  const text = legendArgs(inputs, values)
  argsEl.textContent = text
  argsEl.style.display = text ? '' : 'none'
}

/** The model with the chart's price scale on its price inputs, which the
 *  legend formats as the chart formats prices. */
export function withLegendPricescale<T extends Pick<IndicatorModel, 'inputs'>>(model: T, pricescale: number | undefined): T {
  if (!pricescale || !model.inputs.some(input => input.type === 'price')) return model
  return { ...model, inputs: model.inputs.map(input => input.type === 'price' ? { ...input, pinePricescale: pricescale } : input) }
}
