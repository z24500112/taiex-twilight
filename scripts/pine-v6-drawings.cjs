// The drawings a v6 probe leaves on the chart after its last bar, from the
// native capture (scripts/pine-tv-capture.js) and from the site's model, in one
// comparable form. Coordinates are bar indexes, colors RRGGBBAA, and styles,
// sizes and alignments their Pine constant names. compareDrawings() returns
// one probe column per drawing field, named "@<kind>.<field>", in the shape of
// the plot columns of scripts/pine-v6-probe.cjs. Objects of a kind are paired
// from the newest one backwards, so a difference in how many old drawings each
// side still keeps shows only in "@<kind>.count".
const styles = {
  line: {sol: 'solid', dsh: 'dashed', dot: 'dotted', al: 'arrow_left', ar: 'arrow_right', ab: 'arrow_both'},
  label: {adn: 'arrowdown', aup: 'arrowup', cir: 'circle', cr: 'cross', dia: 'diamond', flg: 'flag',
    lcn: 'label_center', ldn: 'label_down', llf: 'label_left', llwlf: 'label_lower_left', llwrg: 'label_lower_right',
    lrg: 'label_right', lup: 'label_up', luplf: 'label_upper_left', luprg: 'label_upper_right', n: 'none', sq: 'square',
    tdn: 'triangledown', tup: 'triangleup', xcr: 'xcross', to: 'text_outline'},
}
const extend = {n: 'none', l: 'left', r: 'right', b: 'both'}
const yloc = {pr: 'price', ab: 'abovebar', bl: 'belowbar'}
const formats = {0: 'none', 1: 'bold', 2: 'italic', 3: 'bold_italic'}
const hex = n => Math.round(n).toString(16).padStart(2, '0').toUpperCase()

function cssColor(value) {
  if (value === null || value === undefined || value === '') return null
  const text = String(value)
  let match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(text)
  if (match) return hex(match[1]) + hex(match[2]) + hex(match[3]) + hex(255 * Number(match[4] ?? 1))
  match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(text)
  if (match) return (match[1] + (match[2] ?? 'FF')).toUpperCase()
  return text
}

function format(bold, italic) {
  return bold && italic ? 'bold_italic' : bold ? 'bold' : italic ? 'italic' : 'none'
}

// The native drawings: colors index the study palette (or are ARGB integers
// when isRGB), and x coordinates index the graphics time scale positions.
function nativeDrawings(capture) {
  const d = capture.drawings
  const color = index => {
    if (index === null || index === undefined) return null
    // An isRGB study stores the color itself, red in the lowest byte.
    if (d.isRGB) { const n = index >>> 0; return hex(n & 255) + hex(n >> 8 & 255) + hex(n >> 16 & 255) + hex(n >>> 24) }
    return cssColor(d.palette[index])
  }
  // The chart can hold more bars than the script ran on (calc_bars_count);
  // the last chart bar is the script's last bar.
  const bar = x => d.indexes[x] - d.lastIndex + capture.rows.length - 1
  const byId = list => [...list].sort((a, b) => a.id - b.id)
  const lines = byId(d.dwglines).map(l => ({id: l.id, x1: bar(l.x1), y1: l.y1, x2: bar(l.x2), y2: l.y2,
    extend: extend[l.ex] ?? l.ex, style: styles.line[l.st] ?? l.st, color: color(l.ci), width: l.w}))
  const lineById = new Map(lines.map(l => [l.id, l]))
  const coordinates = line => line && [line.x1, line.y1, line.x2, line.y2].join(',')
  const tables = byId(d.dwgtables)
  return {
    lines,
    labels: byId(d.dwglabels).map(l => ({x: bar(l.x), y: l.y, yloc: yloc[l.yl] ?? l.yl, text: l.t, style: styles.label[l.st] ?? l.st,
      color: color(l.ci), textcolor: color(l.tci), size: l.sz, textalign: l.ta, tooltip: l.tt ?? '',
      font: l.tf ?? 'default', format: formats[l.tfrm ?? 0]})),
    boxes: byId(d.dwgboxes).map(b => ({left: bar(b.x1), top: b.y1, right: bar(b.x2), bottom: b.y2, extend: extend[b.ex] ?? b.ex,
      borderStyle: styles.line[b.st] ?? b.st, borderWidth: b.w, borderColor: color(b.c), bgColor: color(b.bc), text: b.t,
      textColor: color(b.tc), textSize: b.ts, hAlign: b.tha, vAlign: b.tva, wrap: b.tw, font: b.tf ?? 'default', format: formats[b.tfrm ?? 0]})),
    tables: tables.map(t => ({position: t.pos, rows: t.rows, columns: t.cols, bgColor: color(t.bgc), frameColor: color(t.frmc),
      frameWidth: t.frmw, borderColor: color(t.brdc), borderWidth: t.brdw})),
    cells: tables.flatMap((t, n) => {
      const own = d.dwgtablecells.filter(c => c.tid === t.id)
      // A cell inside another cell's merge is not drawn.
      const covered = (col, row) => own.some(c => (c.colspan > 1 || c.rowspan > 1) && (c.col !== col || c.row !== row) &&
        col >= c.col && col < c.col + c.colspan && row >= c.row && row < c.row + c.rowspan)
      return own.filter(c => !covered(c.col, c.row)).sort((a, b) => a.row - b.row || a.col - b.col).map(c => ({
        table: n, column: c.col, row: c.row, text: c.t, width: c.w ?? 0, height: c.h ?? 0, textColor: color(c.tc),
        hAlign: c.tha, vAlign: c.tva, textSize: c.ts, bgColor: color(c.bgc), tooltip: c.tt ?? '', font: c.tf ?? 'default',
        format: formats[c.tfrm ?? 0], colspan: c.colspan, rowspan: c.rowspan}))
    }),
    // A linefill whose line was collected stays listed but is not drawn.
    linefills: byId(d.dwglinefills).filter(f => lineById.has(f.line1) && lineById.has(f.line2))
      .map(f => ({color: color(f.ci), line1: coordinates(lineById.get(f.line1)), line2: coordinates(lineById.get(f.line2))})),
    polylines: byId(d.dwgpolylines).map(p => ({points: p.points.map(q => bar(q.x) + ':' + q.y).join(' '), curved: p.crv,
      closed: p.cls, lineColor: color(p.c), fillColor: color(p.fc), lineWidth: p.w, lineStyle: styles.line[p.st] ?? p.st})),
  }
}

// The site's model after the last bar. Objects placed by bar time are read
// back as the index of the bar opening at that time.
function siteDrawings(run, bars) {
  const index = new Map(bars.map((bar, i) => [bar.time, i]))
  const x = (value, xloc) => xloc === 'bar_time' ? (index.get(value) ?? 't' + value) : value
  const lineStyle = l => l.arrowLeft && l.arrowRight ? 'arrow_both' : l.arrowRight ? 'arrow_right' : l.arrowLeft ? 'arrow_left' : l.style
  const line = l => ({x1: x(l.x1, l.xloc), y1: l.y1, x2: x(l.x2, l.xloc), y2: l.y2, extend: l.extend, style: lineStyle(l),
    color: cssColor(l.color), width: l.width})
  const coordinates = l => l && [x(l.x1, l.xloc), l.y1, x(l.x2, l.xloc), l.y2].join(',')
  const tables = run.tables ?? []
  return {
    lines: (run.drawings?.lines ?? []).map(line),
    labels: (run.rendering?.labels ?? []).map(l => ({x: x(l.x, l.xloc), y: l.y, yloc: l.yloc, text: l.text, style: l.style,
      color: cssColor(l.color), textcolor: cssColor(l.textColor), size: l.size, textalign: l.textAlign, tooltip: l.tooltip ?? '',
      font: l.fontFamily ?? 'default', format: format(l.bold, l.italic)})),
    boxes: (run.drawings?.boxes ?? []).map(b => ({left: x(b.left, b.xloc), top: b.top, right: x(b.right, b.xloc), bottom: b.bottom,
      extend: b.extend, borderStyle: b.borderStyle, borderWidth: b.borderWidth, borderColor: cssColor(b.borderColor),
      bgColor: cssColor(b.bgColor), text: b.text, textColor: cssColor(b.textColor), textSize: b.textSize, hAlign: b.hAlign,
      vAlign: b.vAlign, wrap: b.wrap ? 'auto' : 'none', font: b.fontFamily ?? 'default', format: format(b.bold, b.italic)})),
    tables: tables.map(t => ({position: t.position, rows: t.rows, columns: t.columns, bgColor: cssColor(t.bgColor),
      frameColor: cssColor(t.frameColor), frameWidth: t.frameWidth, borderColor: cssColor(t.borderColor), borderWidth: t.borderWidth})),
    cells: tables.flatMap((t, n) => (t.cells ?? []).flatMap((row, r) => row.map((c, col) => {
      if (!c || c.merged) return null
      const merge = (t.merges ?? []).find(m => m.startCol === col && m.startRow === r)
      return {table: n, column: col, row: r, text: c.text ?? '', width: c.width ?? 0, height: c.height ?? 0,
        textColor: cssColor(c.textColor), hAlign: c.hAlign, vAlign: c.vAlign, textSize: c.textSize, bgColor: cssColor(c.bgColor),
        tooltip: c.tooltip ?? '', font: c.fontFamily ?? 'default', format: format(c.bold, c.italic),
        colspan: merge ? merge.endCol - merge.startCol + 1 : 1, rowspan: merge ? merge.endRow - merge.startRow + 1 : 1}
    }).filter(Boolean))),
    linefills: (run.drawings?.linefills ?? []).map(f => ({color: cssColor(f.color), line1: coordinates(f.line1) ?? null,
      line2: coordinates(f.line2) ?? null})),
    polylines: (run.polylines ?? []).map(p => ({points: p.points.map(q => x(q.x, q.xloc) + ':' + q.price).join(' '),
      curved: p.curved, closed: p.closed, lineColor: cssColor(p.lineColor), fillColor: cssColor(p.fillColor),
      lineWidth: p.lineWidth, lineStyle: p.lineStyle})),
  }
}

// One column per kind and field. Table cells pair by table, row and column.
function compareDrawings(native, site) {
  const columns = {}
  for (const kind of Object.keys(native)) {
    const a = native[kind], b = site[kind] ?? []
    columns[`@${kind}.count`] = {compared: 1, valid: 1, differences: a.length === b.length ? 0 : 1,
      ...(a.length !== b.length && {first: {native: a.length, site: b.length}})}
    const pairs = kind === 'cells'
      ? a.map(cell => [cell, b.find(other => other.table === cell.table && other.row === cell.row && other.column === cell.column)])
      : a.slice(-Math.min(a.length, b.length)).map((item, i) => [item, b[b.length - Math.min(a.length, b.length) + i]])
    // Each native cell's text also has a column of its own, named by table,
    // row and column, as "@cells[0:4:0].text".
    if (kind === 'cells') for (const [left, right] of pairs) {
      const same = left.text === right?.text
      // An empty text is a value too (syminfo.basecurrency of a stock).
      columns[`@cells[${left.table}:${left.row}:${left.column}].text`] = {compared: 1, valid: 1,
        differences: same ? 0 : 1, ...(!same && {first: {native: left.text, site: right?.text ?? null}})}
    }
    for (const field of Object.keys(a[0] ?? {})) {
      if (field === 'id') continue
      const stats = {compared: 0, valid: 0, differences: 0}
      for (const [left, right] of pairs) {
        stats.compared++
        if (left[field] !== null && left[field] !== undefined) stats.valid++
        if (left[field] !== right?.[field]) {
          stats.differences++
          stats.first ??= {native: left[field], site: right?.[field] ?? null}
        }
      }
      columns[`@${kind}.${field}`] = stats
    }
  }
  return columns
}

module.exports = {nativeDrawings, siteDrawings, compareDrawings, cssColor}
