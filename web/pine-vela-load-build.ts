import type { Plugin } from 'vite'

// What the chart leaves out when things come in another order than it expects.
// Kept apart from pine-vela-build.ts, whose plot geometry the candle-path
// evidence pins.
const sites: [string, string, number?][] = [
  // The first bars that are painted bring the volume and set the zoom (200 bars). A
  // timeframe chosen while they are on their way takes the place of that first load: the
  // chart had no volume then, and kept the zoom it has without bars. Whichever load is the
  // first to paint does both. The volume a member removed does not come back.
  ['if (opts.firstLoad) this.activateBarLayers();', 'if (opts.firstLoad || !this.stockBarLayers) this.activateBarLayers();', 4],
  ['  activateBarLayers() {\n    this.maybeAutoAddVolume();\n', '  activateBarLayers() {\n    this.stockBarLayers = true;\n    this.maybeAutoAddVolume();\n'],
  ['      else this.fitContent();\n      this.didInitialFit = true;\n', '      else this.fitContent();\n      this.didInitialFit ||= this.bars.length > 0;\n'],
  // It waits for what is known of the symbol: another one by then has to be asked for.
  ['        if (this.qualifiedSymbol() !== symbol || this.volumeOptedOut) return;\n        if (info?.volume !== false)',
    '        if (this.volumeOptedOut) return;\n        if (this.qualifiedSymbol() !== symbol) return this.maybeAutoAddVolume();\n        if (info?.volume !== false)'],
  // The data window hears of a script's values once a second at most, and what came
  // within that second was dropped: it showed those before until the pointer moved. The
  // last one is told when the second is over.
  ['    const now2 = Date.now();\n    if (now2 - (this.contextEmitAt.get(id) ?? 0) < 1e3) return;\n    this.contextEmitAt.set(id, now2);\n    this.events.emit("context:changed", { id });\n',
    `    const now2 = Date.now(), stockRest = 1e3 - (now2 - (this.contextEmitAt.get(id) ?? 0)), stockLater = this.stockContextLater ??= new Map();
    if (stockRest > 0 && stockRest <= 1e3) {
      if (!stockLater.has(id)) stockLater.set(id, setTimeout(() => {
        stockLater.delete(id);
        this.contextEmitAt.delete(id);
        this.emitContextChanged(id);
      }, stockRest));
      return;
    }
    this.contextEmitAt.set(id, now2);
    this.events.emit("context:changed", { id });
`],
]

export function pineVelaLoad(): Plugin {
  return {
    name: 'stock-pine-vela-load',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?', 1)[0]
      if (!/[\\/]@luxalgo[\\/]vela[\\/]dist[\\/]chunk-[^/\\]+\.js$/.test(file) || !code.includes('  emitContextChanged(id) {')) return
      for (const [site, replacement, count = 1] of sites) {
        if (code.split(site).length !== count + 1) throw Error('Revalidate the Vela first load for this package version')
        code = code.split(site).join(replacement)
      }
      return code
    },
  }
}
