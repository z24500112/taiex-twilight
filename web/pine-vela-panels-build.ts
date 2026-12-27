import type { Plugin } from 'vite'

// The data window has the day and the time of the bar. A bar of a day or more has no
// time of its own: the window said 01:00, the opening of the session in UTC.
// Kept apart from pine-vela-build.ts, whose plot geometry the candle-path evidence pins.
const sites: [string, string][] = [
  ['return { date: parts.date, time: parts.time, ohlc:', 'return { date: parts.date, time: this.coords.barInterval >= 864e5 ? "" : parts.time, ohlc:'],
  ['        { label: t23(TEXT6.time), value: readout.time || EM_DASH, color: "" }\n', '        ...(readout.time ? [{ label: t23(TEXT6.time), value: readout.time, color: "" }] : [])\n'],
]

export function pineVelaPanels(): Plugin {
  return {
    name: 'stock-pine-vela-panels',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?', 1)[0]
      if (!/[\\/]@luxalgo[\\/]vela[\\/]dist[\\/]chunk-[^/\\]+\.js$/.test(file)) return
      const found = code.includes('  getDataWindowReadout() {\n') ? sites[0] : code.includes('function dataWindowSections(readout, i18n) {\n') ? sites[1] : undefined
      if (!found) return
      if (code.split(found[0]).length !== 2) throw Error('Revalidate the Vela data window for this package version')
      return code.replace(found[0], () => found[1])
    },
  }
}
