import type { Plugin } from 'vite'

// A script's tables on a phone: painted as small as it takes to be seen whole
// (src/pine-table-fit.ts), and a touch on one asks for it in letters to read. Only
// where the page asks for it with the feature "stockTableFit"; the computer's chart
// paints them as before. Kept apart from pine-vela-build.ts, whose tables these sites
// are in and whose text the evidence of the glyphs pins: this runs after it.
const sites: [string, string][] = [
  ['this.features = ["stockTables", ', 'this.features = ["stockTables", "stockTableFit", '],
  ['      case "stockTables":\n        this.scene.stockTablesHidden = value === false;\n        break;',
    '      case "stockTables":\n        this.scene.stockTablesHidden = value === false;\n        break;\n      case "stockTableFit":\n        this.scene.stockTableFit = value || null;\n        break;'],
  // What is in them, for the page that shows them large.
  ['  readFeature(key) {\n    switch (key) {',
    `  readFeature(key) {
    switch (key) {
      case "stockTables":
        return {
          background: this.theme.background,
          textColor: this.theme.textColor,
          items: [...this.scene.indicators.values()].flatMap((m) => (m.tables ?? []).filter(tableHasContent).map((table) => ({ id: m.id, table })))
        };`],
  ['    this.stockCovers = scene.stockCovers = [];', '    this.stockCovers = scene.stockCovers = [];\n    this.stockFit = scene.stockTableFit ? new Map() : null;'],
  ['    for (const [paneId, entry] of stockTables) stockAdd(paneId, Infinity, entry);',
    `    for (const [paneId, entry] of stockTables) {
      if (this.stockFit) {
        const fit = this.stockFit.get(paneId) ?? { top: scene.panes.get(paneId)?.kind === "study" ? 4 : scene.stockTableFit.top, tables: [], sizes: null };
        fit.tables.push(...entry.tables);
        this.stockFit.set(paneId, fit);
      }
      stockAdd(paneId, Infinity, entry);
    }`],
  ['this.stockCovers.push({ pane: pane.id, x, y, w, h, solid });', 'this.stockCovers.push({ pane: pane.id, top: pane.bounds.top, x, y, w, h, solid });'],
  ['theme, stockCover }, paneTips);', 'theme, stockCover, stockFit: this.stockFit?.get(pane.id) }, paneTips);'],
  // A cell is at least as wide and as high as its words, where the whole is made to fit.
  ['    let h2 = (Math.floor(textHeight * pixelRatio) + 1) / pixelRatio;', '    let h2 = (Math.floor(textHeight * pixelRatio) + 1) / pixelRatio;\n    const stockOwn = args.stockFit ? [w2, h2] : null;'],
  ['    return { w: w2, h: h2 };\n  };\n  const gap =', '    return stockOwn ? { w: Math.max(w2, stockOwn[0]), h: Math.max(h2, stockOwn[1]) } : { w: w2, h: h2 };\n  };\n  const gap ='],
  ['function paintTable(ctx, t9, args, tips) {\n  if (!tableHasContent(t9)) return;',
    `function paintTable(ctx, t9, args, tips) {
  const { stockFit, stockCover } = args;
  if (!stockFit) return stockPaintTable(ctx, t9, args, tips);
  if (!stockFit.sizes) {
    stockFit.sizes = new Map();
    for (const t of stockFit.tables) {
      const layout = tableHasContent(t) ? layoutTable(ctx, t, args) : null, frame = t.frameColor && t.frameWidth > 0 ? 2 * t.frameWidth : 0;
      if (layout && layout.w > 0 && layout.h > 0) stockFit.sizes.set(t, { position: t.position, w: layout.w + frame, h: layout.h + frame });
    }
  }
  const size = stockFit.sizes.get(t9);
  if (!size) return;
  const place = fitTable(size, [...stockFit.sizes.values()], args.plotWidth, args.paneHeight, stockFit.top), near = [];
  if (!place) return;
  const { x, y, scale: k } = place;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(k, k);
  stockPaintTable(ctx, t9, { ...args, stockAt: { x: 0, y: 0 }, stockCover: (left, top, w, h, solid) => stockCover?.(x + left * k, y + top * k, w * k, h * k, solid) }, near);
  ctx.restore();
  for (const tip of near) tips.push({ ...tip, left: x + tip.left * k, top: y + tip.top * k, right: x + tip.right * k, bottom: y + tip.bottom * k });
}
function stockPaintTable(ctx, t9, args, tips) {
  if (!tableHasContent(t9)) return;`],
  ['  const { x, y } = anchorOrigin(t9.position, layout.w + 2 * fw, layout.h + 2 * fw, args);',
    '  const { x, y } = args.stockAt ?? anchorOrigin(t9.position, layout.w + 2 * fw, layout.h + 2 * fw, args);'],
  // A touch on a table, unless the page is waiting for one on the chart itself.
  ['  handleClick(x, y) {\n    if (this.coords.barCount === 0) return;',
    `  handleClick(x, y) {
    if (this.scene.stockTableFit && this.scene.stockCovers?.some((c) => x >= c.x && x <= c.x + c.w && y >= c.top + c.y && y <= c.top + c.y + c.h) && !this.dataCanvas.dispatchEvent(new CustomEvent("pine-table-touch", { bubbles: true, cancelable: true }))) return;
    if (this.coords.barCount === 0) return;`],
  // The button for them stands beside the price scale.
  ['    if (stockHasTables !== this.stockHasTables) {',
    '    if (this.scene.stockTableFit && this.stockScaleWidth !== this.rightAxisW) {\n      this.stockScaleWidth = this.rightAxisW;\n      this.dataCanvas.dispatchEvent(new CustomEvent("pine-scale-width", { bubbles: true, detail: this.rightAxisW }));\n    }\n    if (stockHasTables !== this.stockHasTables) {'],
]

export function pineVelaTables(): Plugin {
  return {
    name: 'stock-pine-vela-tables',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?', 1)[0]
      if (!/[\\/]@luxalgo[\\/]vela[\\/]dist[\\/]chunk-[^/\\]+\.js$/.test(file) || !code.includes('function mergeRenderPlan(')) return
      for (const [site, replacement] of sites) {
        if (code.split(site).length !== 2) throw Error('Revalidate the Vela tables for this package version: ' + site)
        code = code.replace(site, () => replacement)
      }
      return 'import {fitTable} from "/src/pine-table-fit.ts";\n' + code
    },
  }
}
