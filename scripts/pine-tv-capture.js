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
  async run({name, source, resume = false}) {
    // A resumed or repeated save may omit the source of the previous run.
    if (!source && resume) source = this.lastSource, name = name ?? this.lastName
    this.lastSource = source
    this.lastName = name
    const title = this.title(source)
    if (!title) throw Error('the probe declares no title')
    const before = this.consoleLines().length
    if (!resume) {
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
    const plots = meta.plots.map(p => ({id: p.id, type: p.type, title: meta.styles?.[p.id]?.title ?? null}))
    const rows = []
    study._study.data().each((i, v) => { rows.push(Array.from(v, x => (x === undefined || Number.isNaN(x)) ? null : x)); return false })
    const series = this.series()
    const capture = {tool: 'pine-tv-capture', name, captured: new Date().toISOString(), page: location.origin + location.pathname,
      layout: document.title, chart: {symbol: this.chart().symbol(), resolution: this.chart().resolution(), ...series, bars: undefined},
      seriesBars: series.bars.length, study: {title, id: study._study.id?.(), inputs: study.getInputValues(), plots,
        pine: meta.pine ?? null, shortDescription: meta.shortDescription ?? null},
      source, console: this.consoleLines().slice(before), rows}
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
