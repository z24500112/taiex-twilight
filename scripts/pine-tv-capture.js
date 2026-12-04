// Installed into the logged-in TradingView chart page ("Pine 相容性驗證" layout)
// through the browser tool. It runs one Pine probe verbatim and saves the native
// output as JSON in the browser's download folder:
//   await window.__pineCapture.run({name, source})
// The chart must already show the full history (scrollToFirstBar). Each step
// waits at most about 35 seconds so that one browser call stays within its time
// limit; call run() again with {resume:true} if it reports "pending".
window.__pineCapture = {
  chart() { return window.TradingViewApi.activeChart() },
  editor() { return document.querySelector('.monaco-editor.pine-editor-monaco textarea') },
  // The Pine Editor text, replaced at once by a paste so that the editor's
  // bracket and indentation helpers do not alter the source.
  setSource(source) {
    const area = this.editor()
    area.focus()
    area.dispatchEvent(new KeyboardEvent('keydown', {key: 'a', code: 'KeyA', keyCode: 65, ctrlKey: true, bubbles: true, cancelable: true}))
    const data = new DataTransfer()
    data.setData('text/plain', source)
    area.dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true}))
  },
  consoleLines() {
    const panel = [...document.querySelectorAll('[class*="console"]')].map(e => e.innerText).filter(Boolean).at(-1) ?? ''
    return panel.split(/\n/).filter(Boolean)
  },
  study(title) {
    const c = this.chart()
    const found = c.getAllStudies().find(s => s.name === title)
    return found && c.getStudyById(found.id)
  },
  title(source) { return /indicator\(\s*"([^"]+)"/.exec(source)?.[1] ?? /strategy\(\s*"([^"]+)"/.exec(source)?.[1] },
  async wait(test, seconds) {
    for (let i = 0; i < seconds * 4; i++) {
      const value = test()
      if (value) return value
      await new Promise(r => setTimeout(r, 250))
    }
  },
  series() {
    const ms = this.chart()._chartWidget.model().mainSeries()
    const bars = []
    ms.bars().each((i, v) => { bars.push(Array.from(v)); return false })
    const info = ms.symbolInfo()
    const props = ms.properties().childs()
    return {bars, symbolInfo: JSON.parse(JSON.stringify(info, (k, v) => typeof v === 'function' ? undefined : v)),
      dividendsAdjustment: props.dividendsAdjustment.value(), backAdjustment: props.backAdjustment.value(),
      settlementAsClose: props.settlementAsClose?.value(), sessionId: props.sessionId?.value()}
  },
  // The script's drawings after its last bar, as the chart holds them: every
  // line, label, box, table, table cell, linefill and polyline with its raw
  // fields. Colors are indexes into the study palette (or ARGB integers when the
  // study is isRGB); x coordinates are indexes into graphics._indexes, which
  // hold time scale positions of the main series (firstIndex is bar 0 when the
  // chart shows the full history).
  drawings(study) {
    const so = study._study, graphics = so.graphics(), collection = graphics._primitivesCollection
    const plain = value => JSON.parse(JSON.stringify(value, (k, v) => v instanceof Map ? Object.fromEntries(v) : v))
    const collect = (node, path, list) => {
      if (!node || typeof node !== 'object') return
      if (node._primitivesDataById) {
        const byId = node._primitivesDataById
        for (const data of byId instanceof Map ? byId.values() : Object.values(byId)) list.push({...plain(data), path})
        return
      }
      if (node instanceof Map) for (const [key, value] of node) collect(value, path + '/' + key, list)
    }
    const kinds = {}
    for (const kind of ['dwglines', 'dwglabels', 'dwgboxes', 'dwgtables', 'dwgtablecells', 'dwglinefills', 'dwgpolylines']) {
      const list = []
      collect(collection[kind], '', list)
      kinds[kind] = list
    }
    const palette = []
    try {
      const colors = so.properties().childs().palettes.childs().palette_common.childs().colors.childs()
      for (const key of Object.keys(colors).filter(k => /^\d+$/.test(k))) palette[Number(key)] = colors[key].childs().color.value()
    } catch { /* a study without drawings has no palette */ }
    const bars = this.chart()._chartWidget.model().mainSeries().bars()
    return {isRGB: so.metaInfo().isRGB ?? false, palette, indexes: Array.from(graphics._indexes ?? []),
      firstIndex: bars.firstIndex(), lastIndex: bars.lastIndex(), ...kinds}
  },
  async run({name, source, resume = false}) {
    // A resumed or repeated save may omit the source of the previous run.
    if (!source && resume) source = this.lastSource, name = name ?? this.lastName
    this.lastSource = source
    this.lastName = name
    const title = this.title(source)
    if (!title) throw Error('the probe declares no title')
    const before = this.consoleLines().length
    if (!resume) {
      // A study of the same title would be updated in place, and its earlier
      // output read before the new one arrives.
      for (const s of this.chart().getAllStudies().filter(s => s.name === title)) this.chart().removeEntity(s.id)
      this.setSource(source)
      await new Promise(r => setTimeout(r, 400))
      document.querySelector('button[data-qa-id="add-script-to-chart"]').click()
    }
    const study = await this.wait(() => {
      const s = this.study(title)
      return s && !s.isLoading() && s._study.data().size() > 0 && s
    }, 34)
    if (!study) {
      const lines = this.consoleLines()
      const errors = lines.slice(before).filter(l => /error|錯誤|cannot|could not/i.test(l))
      return {status: errors.length ? 'error' : 'pending', console: lines.slice(-12)}
    }
    const meta = study._study.metaInfo()
    // plotcandle and plotbar keep their title on the ohlc group: each price is
    // stored as "<title>.open" and so on. Colorers keep the plot they color.
    const plotTitle = p => meta.styles?.[p.id]?.title ?? (p.type.startsWith('ohlc_') && p.type !== 'ohlc_colorer' && meta.ohlcPlots?.[p.target]?.title
      ? meta.ohlcPlots[p.target].title + '.' + p.type.slice(5) : null)
    const plots = meta.plots.map(p => ({id: p.id, type: p.type, title: plotTitle(p), ...(p.target && {target: p.target}), ...(p.palette && {palette: p.palette})}))
    const rows = []
    study._study.data().each((i, v) => { rows.push(Array.from(v, x => (x === undefined || Number.isNaN(x)) ? null : x)); return false })
    const series = this.series()
    const capture = {tool: 'pine-tv-capture', name, captured: new Date().toISOString(), page: location.origin + location.pathname,
      layout: document.title, chart: {symbol: this.chart().symbol(), resolution: this.chart().resolution(), ...series, bars: undefined},
      seriesBars: series.bars.length, study: {title, id: study._study.id?.(), inputs: study.getInputValues(), plots,
        // The script's inputs as declared (id, title, type, default), to tell an override from a default.
        inputsMeta: (meta.inputs ?? []).map(({id, name, type, defval}) => ({id, name, type, defval})),
        pine: meta.pine ?? null, shortDescription: meta.shortDescription ?? null,
        ...(meta.palettes && {palettes: meta.palettes, paletteColors: meta.defaults?.palettes ?? null}),
        // hline() and fill() have no values by bar: their settings are the
        // study's bands and filled areas with their default styles.
        ...(meta.bands?.length && {bands: meta.bands, bandStyles: meta.defaults?.bands ?? null}),
        ...(meta.filledAreas?.length && {filledAreas: meta.filledAreas, filledAreaStyles: meta.defaults?.filledAreasStyle ?? null})},
      source, console: this.consoleLines().slice(before), rows}
    if (Object.keys(meta.graphics ?? {}).some(kind => kind.startsWith('dwg'))) capture.drawings = this.drawings(study)
    const blob = new Blob([JSON.stringify(capture)], {type: 'application/json'})
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = name
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
    return {status: 'saved', name, rows: rows.length, plots: plots.length, bytes: blob.size,
      first: new Date(rows[0][0] * 1000).toISOString().slice(0, 10), last: new Date(rows.at(-1)[0] * 1000).toISOString().slice(0, 10)}
  },
}
'installed'
