import type { Plugin } from 'vite'

// The chart passes over a bar whose high is its low: a stock held at its limit all
// afternoon left the chart empty there, though its bars, the volume and what the scripts
// made of them were all in place. TradingView draws a short line at the price. Only a bar
// without a price is passed over. Kept apart from pine-vela-build.ts, whose plot geometry
// the candle-path evidence pins.
const priced = (bar: string) => `if (!${bar} || ${bar}.high == null || !(${bar}.high >= ${bar}.low)) continue;`
const sites: [string, string, number][] = [
  ['if (!b || b.high <= b.low) continue;', priced('b'), 3],
  ['if (!bar || bar.high <= bar.low) continue;', priced('bar'), 2],
  // Zoomed out, a bar is its high-low stick alone: one pixel at the least.
  ['const minH = extent === "body" ? 1 / coords.dpr : 0;', 'const minH = 1 / coords.dpr;', 2],
  ['b.rect(g.wickX, hY, g.wickW, lY - hY, wCol);', 'b.rect(g.wickX, hY, g.wickW, Math.max(1 / coords.dpr, lY - hY), wCol);', 1],
  ['b.rect(x - 0.5, hY, 1, lY - hY, c);', 'b.rect(x - 0.5, hY, 1, Math.max(1 / coords.dpr, lY - hY), c);', 1],
  ['          ctx.moveTo(x, hY);\n          ctx.lineTo(x, lY);\n        }\n        ctx.stroke();', '          ctx.moveTo(x, hY);\n          ctx.lineTo(x, Math.max(hY + 1 / coords.dpr, lY));\n        }\n        ctx.stroke();', 1],
  ['      ctx.lineTo(x, lY);\n      if (drawTicks) {', '      ctx.lineTo(x, Math.max(hY + 1 / coords.dpr, lY));\n      if (drawTicks) {', 1],
]

export function pineVelaCandles(): Plugin {
  return {
    name: 'stock-pine-vela-candles',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?', 1)[0]
      if (!/[\\/]@luxalgo[\\/]vela[\\/]dist[\\/]chunk-[^/\\]+\.js$/.test(file) || !code.includes('function aggregateCandleColumns(')) return
      for (const [site, replacement, count] of sites) {
        if (code.split(site).length !== count + 1) throw Error('Revalidate the Vela candles for this package version')
        code = code.split(site).join(replacement)
      }
      return code
    },
  }
}
