import type { Plugin } from 'vite'

// A live chart is static while it is replayed: a live session reads the week or
// month a request asks for as it stands today, with days that the replay has yet
// to show. It is live again behind the replay, also behind one that was played to
// its last bar, with the bars that came meanwhile. A session hears whether the
// replay begins or ends: the chart goes on from what it calculates in one alone
// (src/pine-engine.ts).
// Kept apart from pine-vela-build.ts, whose plot geometry the candle-path
// evidence pins, and applied behind it: these are the sessions it keeps.
const sites: [string, string][] = [
  ['    const mode = this.config.live && !record.prepared.reactsToViewport && record.engine.capabilities.streaming ? "live" : "static";\n    record.stockSessionMode = mode;',
    '    const mode = record.stockSessionMode = this.stockModeOf(record);'],
  ['        mode,\n        // Mid-backfill session starts', '        mode,\n        stockReplay: this.replayQueue !== null,\n        // Mid-backfill session starts'],
  ['  reexecuteIndicators(keepStatic = false) {\n    for (const record of this.registry.all()) {\n      if (record.hidden || !record.session) continue;\n' +
    '      if (keepStatic && record.stockSessionMode === "static") {\n',
  '  stockModeOf(record) {\n    return this.config.live && this.replayQueue === null && !record.prepared.reactsToViewport && record.engine.capabilities.streaming ? "live" : "static";\n  }\n' +
    '  reexecuteIndicators(keepStatic = false, changedOnly = false) {\n    for (const record of this.registry.all()) {\n      if (record.hidden || !record.session) continue;\n' +
    '      const stockMode = this.stockModeOf(record);\n      if (changedOnly && record.stockSessionMode === stockMode) continue;\n' +
    '      if (keepStatic && record.stockSessionMode === "static" && stockMode === "static") {\n'],
  ['record.session.notifyBars("stockReset");', 'record.session.notifyBars(this.replayQueue !== null ? "stockReplay" : "stockReset");'],
  ['      } else if (this.config.live) {\n        this.restartNativeIndicators();\n        this.restartChartTypeEngine();\n',
    '      } else if (this.config.live) {\n        this.restartNativeIndicators();\n        this.restartChartTypeEngine();\n        this.reexecuteIndicators(true, true);\n'],
]

export function pineVelaReplay(): Plugin {
  return {
    name: 'stock-pine-vela-replay',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?', 1)[0]
      if (!/[\\/]@luxalgo[\\/]vela[\\/]dist[\\/]chunk-[^/\\]+\.js$/.test(file) || !code.includes('  reexecuteIndicators(keepStatic = false) {')) return
      for (const [site, replacement] of sites) {
        if (code.split(site).length !== 2) throw Error('Revalidate the Vela replay sessions for this package version')
        code = code.replace(site, () => replacement)
      }
      return code
    },
  }
}
