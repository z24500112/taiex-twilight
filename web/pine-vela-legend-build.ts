import type { Plugin } from 'vite'

// TradingView's legend follows an indicator's name with its input values.
// Vela's legend rows keep each indicator's inputs and current values; these
// three sites (a new row, an updated row, changed inputs) hand them to
// src/pine-legend-args.ts. Kept apart from pine-vela-build.ts, whose plot
// geometry the candle-path evidence pins.
const sites: [string, string][] = [
  ['    titleWrap.appendChild(titleEl);', '    titleWrap.appendChild(titleEl);\n    stockLegendArgs(titleEl, inputs, values);'],
  ['      existing.titleEl.textContent = title;', '      existing.titleEl.textContent = title;\n      stockLegendArgs(existing.titleEl, inputs, values);'],
  ['    row2.values = { ...row2.values, ...values };', '    row2.values = { ...row2.values, ...values };\n    stockLegendArgs(row2.titleEl, row2.inputs, row2.values);'],
]

export function pineVelaLegend(): Plugin {
  return {
    name: 'stock-pine-vela-legend',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?', 1)[0]
      if (!/[\\/]@luxalgo[\\/]vela[\\/]dist[\\/]chunk-[^/\\]+\.js$/.test(file) ||!code.includes('  setValues(id, values, props) {')) return
      for (const [site, replacement] of sites) {
        if (code.split(site).length !== 2) throw Error('Revalidate the Vela legend input values for this package version')
        code = code.replace(site, () => replacement)
      }
      return 'import {stockLegendArgs} from "/src/pine-legend-args.ts";\n' + code
    },
  }
}
