// Layout checks run inside the page (page.evaluate(layoutIssues, {theme})).
// The function is self-contained: Playwright sends its source to the page.
// Each issue: {kind, where, detail}. Kinds:
//   page-overflow  the page scrolls sideways (outside a scrolling container)
//   spill          text or a control runs outside its own box or its panel
//   clipped        text cut off by overflow:hidden without an ellipsis
//   row-height     controls on one line with different heights
//   row-centre     controls on one line whose centres differ by more than 2px
//   overlap        two neighbours in a row or grid overlap
//   wrap-gap       a wrapping row whose next line sits far below the last
//   column         a table's header and cells don't share their column edges
//   numbers        a numeric column mixes alignments
//   dark-surface   a dark area left on the light theme
//   contrast       text below 4.5:1 (3:1 for large text) on its background
// Elements inside a .theme-dark-island (none since the Pine workspace took
// the light theme, 2026-12-10) get island:true and are reported, not counted.
function layoutIssues({theme, only}) {
  const issues = []
  const vw = document.documentElement.clientWidth
  const seen = new Set()
  const where = el => {
    const parts = []
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      const cls = [...e.classList].slice(0, 2).join('.')
      parts.unshift(e.tagName.toLowerCase() + (cls ? '.' + cls : ''))
    }
    const text = (el.getAttribute('aria-label') || el.innerText || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 30)
    return parts.join(' > ') + (text ? ` 「${text}」` : '')
  }
  const add = (kind, el, detail) => {
    const key = kind + where(el)
    if (seen.has(key)) return
    seen.add(key)
    issues.push({kind, where: where(el), detail, island: !!el.closest('.theme-dark-island')})
  }
  const style = el => getComputedStyle(el)
  const shown = el => {
    if (el.closest('svg, canvas, [aria-hidden="true"], .sr-only, .visually-hidden, template')) return false
    const r = el.getBoundingClientRect(), s = style(el)
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.05
  }
  const scrolls = el => { const s = style(el); return /auto|scroll/.test(s.overflowX) || /auto|scroll/.test(s.overflowY) }
  const clips = el => { const s = style(el); return /hidden|clip/.test(s.overflowX) || /hidden|clip/.test(s.overflowY) }
  const inScroller = el => { for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) if (scrolls(e) || clips(e)) return true; return false }
  const all = (only ? [...new Set(only)] : [...document.body.querySelectorAll('*')]).filter(shown)

  // 1. The page itself scrolls sideways.
  if (document.documentElement.scrollWidth > vw + 1) {
    const culprits = all.filter(el => el.getBoundingClientRect().right > vw + 1 && !inScroller(el) && style(el).position !== 'fixed')
    const outer = culprits.filter(el => !culprits.includes(el.parentElement))
    for (const el of outer.slice(0, 5)) add('page-overflow', el, `右緣 ${Math.round(el.getBoundingClientRect().right)}px > 視窗 ${vw}px`)
    if (!outer.length) issues.push({kind: 'page-overflow', where: 'html', detail: `scrollWidth ${document.documentElement.scrollWidth} > ${vw}`})
  }

  // 2. Text or controls running out of their own box, or cut off.
  const leaves = all.filter(el => /^(BUTTON|A|LABEL|TH|TD|SPAN|SMALL|B|STRONG|P|H1|H2|H3|H4|LI|DT|DD|SELECT|OPTION|SUMMARY|LEGEND)$/.test(el.tagName))
  for (const el of leaves) {
    if (scrolls(el) || el.tagName === 'OPTION') continue
    const s = style(el)
    const over = el.scrollWidth - el.clientWidth
    if (over > 1 && el.clientWidth > 0) {
      if (clips(el)) { if (s.textOverflow !== 'ellipsis' && el.innerText.trim()) add('clipped', el, `內容寬 ${el.scrollWidth}px，只顯示 ${el.clientWidth}px`) }
      else if (/^(BUTTON|TH|TD|LABEL|SELECT|SUMMARY)$/.test(el.tagName) && s.display !== 'inline' && s.display !== 'contents') add('spill', el, `內容超出 ${over}px`)
    }
  }
  // A control past its panel's right edge (inside a panel, dialog or card),
  // unless a scrolling or clipping container between them holds it.
  for (const el of all.filter(e => /^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(e.tagName))) {
    const box = el.closest('.panel, dialog, .card, section, fieldset')
    if (!box || box === el) continue
    let held = false
    for (let e = el.parentElement; e && e !== box; e = e.parentElement) if (scrolls(e) || clips(e)) { held = true; break }
    if (held) continue
    const r = el.getBoundingClientRect(), b = box.getBoundingClientRect()
    if (r.right > b.right + 1 || r.left < b.left - 1) add('spill', el, `超出所屬區塊 ${Math.round(Math.max(r.right - b.right, b.left - r.left))}px`)
  }
  // A drop-down too narrow for its chosen option: the text is cut off.
  const measure = document.createElement('canvas').getContext('2d')
  for (const el of all.filter(e => e.tagName === 'SELECT' && e.selectedOptions?.[0])) {
    const s = style(el)
    measure.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`
    const text = measure.measureText(el.selectedOptions[0].textContent.trim()).width
    const room = el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) - 14   // the arrow
    if (text > room + 2) add('clipped', el, `選項文字寬 ${Math.round(text)}px，只有 ${Math.round(room)}px`)
  }

  // 3/4. Controls sharing a line in a flex or grid row.
  // A label drawn as the box around its input (border or background) is the
  // control the eye sees; otherwise the input or select inside it is.
  const boxed = el => { const s = style(el); return parseFloat(s.borderTopWidth) > 0 || !/rgba\(0, 0, 0, 0\)|transparent/.test(s.backgroundColor) }
  const control = el => /^(BUTTON|INPUT|SELECT)$/.test(el.tagName) && !['checkbox', 'radio', 'range', 'color', 'file', 'hidden'].includes(el.type) ? el
    : el.tagName === 'LABEL' ? (boxed(el) ? el : el.querySelector(':scope > input:not([type=checkbox]):not([type=radio]), :scope > select')) : null
  for (const row of all.filter(el => /flex|grid/.test(style(el).display))) {
    const s = style(row)
    if (s.display.includes('flex') && s.flexDirection.startsWith('column')) continue
    // A narrow screen opens the stock page's list and side column as drawers
    // over the chart, in the same grid cell: an overlay, not a collision.
    const kids = [...row.children].filter(shown).filter(k => !/absolute|fixed/.test(style(k).position))
      .filter(k => !k.matches('.workbench-list.open, .workbench-side.open'))
    const boxes = kids.map(k => [k, k.getBoundingClientRect()])
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const [a, ra] = boxes[i], [b, rb] = boxes[j]
      const x = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left), y = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top)
      if (x > 2 && y > 2) add('overlap', b, `與「${where(a)}」重疊 ${Math.round(x)}×${Math.round(y)}px`)
    }
    // A wrapping row whose second line sits far below the first: the items
    // carry a margin meant for stacked forms.
    if (s.flexWrap === 'wrap' && boxes.length > 1) {
      const lines = []
      for (const b of [...boxes].sort((p, q) => p[1].top - q[1].top)) {
        const last = lines[lines.length - 1], centre = (b[1].top + b[1].bottom) / 2
        if (last && centre > last.top && centre < last.bottom) { last.top = Math.min(last.top, b[1].top); last.bottom = Math.max(last.bottom, b[1].bottom); last.items.push(b) }
        else lines.push({top: b[1].top, bottom: b[1].bottom, items: [b]})
      }
      const allowed = Math.max(20, parseFloat(s.rowGap) || 0) + 2
      for (let i = 1; i < lines.length; i++) {
        const gap = lines[i].top - lines[i - 1].bottom
        if (gap > allowed) { add('wrap-gap', lines[i].items[0][0], `換行後與上一行相隔 ${Math.round(gap)}px`); break }
      }
    }
    if (s.alignItems === 'baseline' || s.alignItems === 'stretch' && s.display.includes('grid')) continue
    const controls = kids.map(k => [k, control(k)]).filter(([, c]) => c && shown(c)).map(([k, c]) => [k, c, c.getBoundingClientRect()])
    for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
      const [, a, ra] = controls[i], [, b, rb] = controls[j]
      const sameLine = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top) > Math.min(ra.height, rb.height) / 2
      if (!sameLine) continue
      // Small icon buttons are not form controls of the row's height.
      if (Math.min(ra.height, rb.height) < 24 || Math.min(ra.width, rb.width) < 24) continue
      const dh = Math.abs(ra.height - rb.height), dc = Math.abs((ra.top + ra.bottom) / 2 - (rb.top + rb.bottom) / 2)
      // An icon-only button is meant to be smaller: only its centre line counts.
      const icon = el => el.tagName === 'BUTTON' && !el.innerText.trim()
      if (dh > 2 && !icon(a) && !icon(b)) add('row-height', b, `與「${where(a)}」高度差 ${dh.toFixed(1)}px`)
      else if (dc > 2) add('row-centre', b, `與「${where(a)}」中線差 ${dc.toFixed(1)}px`)
    }
  }

  // 5. Tables: header and body share column edges; numbers align one way.
  for (const table of all.filter(el => el.tagName === 'TABLE')) {
    const head = table.tHead?.rows[table.tHead.rows.length - 1], body = table.tBodies[0]?.rows[0]
    // A table laid out as cards on a phone hides its header: nothing to line up.
    const shown = el => el.getBoundingClientRect().width > 0 && style(el).display !== 'none'
    if (head && body && shown(head) && head.cells.length === body.cells.length && ![...head.cells, ...body.cells].some(c => c.colSpan > 1)) {
      for (let i = 0; i < head.cells.length; i++) {
        const h = head.cells[i].getBoundingClientRect(), d = body.cells[i].getBoundingClientRect()
        if (Math.abs(h.left - d.left) > 1 || Math.abs(h.right - d.right) > 1) { add('column', head.cells[i], `第 ${i + 1} 欄表頭與內容邊界差 ${Math.round(Math.max(Math.abs(h.left - d.left), Math.abs(h.right - d.right)))}px`); break }
      }
    }
    const rows = [...(table.tBodies[0]?.rows || [])].slice(0, 30)
    const columns = Math.max(0, ...rows.map(r => r.cells.length))
    for (let i = 0; i < columns; i++) {
      const cells = rows.map(r => r.cells[i]).filter(c => c && /^[−\-+]?[\d,]+(\.\d+)?%?$/.test(c.innerText.trim()))
      const aligns = new Set(cells.map(c => style(c).textAlign.replace('start', 'left').replace('end', 'right')))
      if (cells.length >= 3 && aligns.size > 1) add('numbers', cells[0], `第 ${i + 1} 欄數字對齊不一致：${[...aligns].join('/')}`)
    }
  }

  // 6. Light theme: dark areas left over, and text contrast.
  const rgba = c => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return {r: p[0], g: p[1], b: p[2], a: p[3] ?? 1} }
  const lum = ({r, g, b}) => { const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
  const mix = (top, under) => ({r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1})
  const backdrop = el => {
    const layers = []
    for (let e = el; e; e = e.parentElement) {
      const s = style(e)
      if (s.backgroundImage !== 'none' && !s.backgroundImage.startsWith('url')) return null   // gradients: not judged
      const c = rgba(s.backgroundColor)
      if (c && c.a > 0) { layers.push(c); if (c.a >= 0.99) break }
    }
    let colour = theme === 'light' ? {r: 255, g: 255, b: 255, a: 1} : {r: 0, g: 0, b: 0, a: 1}
    for (const c of layers.reverse()) colour = mix(c, colour)
    return colour
  }
  if (theme === 'light') for (const el of all) {
    const c = rgba(style(el).backgroundColor)
    if (!c || c.a < 0.5 || el.closest('.theme-dark-island')) continue
    const r = el.getBoundingClientRect()
    if (r.width * r.height > 20000 && lum(c) < 0.12) add('dark-surface', el, `背景 ${style(el).backgroundColor}`)
  }
  for (const el of all) {
    const text = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())
    if (!text) continue
    const s = style(el), fg = rgba(s.color), bg = backdrop(el)
    if (!fg || !bg || fg.a === 0) continue   // transparent text over a drawn copy (the code editor)
    const ink = mix(fg, bg)
    const [hi, lo] = [lum(ink), lum(bg)].sort((a, b) => b - a)
    const ratio = (hi + 0.05) / (lo + 0.05)
    const large = parseFloat(s.fontSize) >= 24 || parseFloat(s.fontSize) >= 18.66 && +s.fontWeight >= 700
    const disabled = el.closest(':disabled, [aria-disabled="true"]')
    if (!disabled && ratio < (large ? 3 : 4.5)) add('contrast', el, `對比 ${ratio.toFixed(2)}:1（${s.color} / ${bg ? `rgb(${Math.round(bg.r)} ${Math.round(bg.g)} ${Math.round(bg.b)})` : '?'}）`)
  }
  // Chart text drawn in SVG: against its own outline when it has one (a halo
  // painted under the text), otherwise against the chart's background.
  for (const text of only ? only.filter(e => e.tagName === 'text') : document.querySelectorAll('svg text')) {
    const r = text.getBoundingClientRect(), s = style(text)
    if (!r.width || !r.height || s.visibility === 'hidden' || s.display === 'none' || !text.textContent.trim()) continue
    const fill = rgba(s.fill)
    if (!fill || fill.a === 0) continue
    const halo = s.stroke !== 'none' && parseFloat(s.strokeWidth) >= 1 ? rgba(s.stroke) : null
    const bg = halo && halo.a > 0.5 ? {...halo, a: 1} : backdrop(text.closest('svg'))
    if (!bg) continue
    const ink = mix(fill, bg), [hi, lo] = [lum(ink), lum(bg)].sort((a, b) => b - a)
    const ratio = (hi + 0.05) / (lo + 0.05)
    if (ratio < 3) add('contrast', text, `圖表文字對比 ${ratio.toFixed(2)}:1（${s.fill}${halo ? ' 描邊 ' + s.stroke : ''}）`)
  }
  return issues
}
// Hover pass, run in the page. hoverTargets() marks up to two visible
// elements for every selector the site styles on :hover, and the charts'
// plot areas; the audit then moves the mouse onto each and calls
// hoverIssues() for the hovered element, its text, and any tooltip shown.
function hoverTargets() {
  const bases = new Set()
  const walk = rules => { for (const rule of rules) {
    if (rule.cssRules && !rule.selectorText) { walk(rule.cssRules); continue }
    if (!rule.selectorText?.includes(':hover')) continue
    for (const part of rule.selectorText.split(',')) {
      const i = part.indexOf(':hover')
      if (i < 0) continue
      const base = part.slice(0, i).trim().replace(/:not\([^)]*\)$/, '')
      if (base && !/::|:focus|:active/.test(base)) bases.add(base)
    }
  } }
  for (const sheet of document.styleSheets) { try { walk(sheet.cssRules) } catch { /* other origin */ } }
  document.querySelectorAll('[data-hover-target]').forEach(el => el.removeAttribute('data-hover-target'))
  const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled }
  const targets = []
  for (const base of bases) {
    let found = []
    try { found = [...document.querySelectorAll(base)].filter(shown) } catch { continue }
    for (const el of found.slice(0, 2)) { if (!el.hasAttribute('data-hover-target')) { el.setAttribute('data-hover-target', String(targets.length)); targets.push(base) } }
  }
  // Chart plot areas show readouts and tooltips under the mouse.
  for (const el of [...document.querySelectorAll('svg[data-testid], .echart, .price-chart svg, .intraday-chart, [role="img"]')].filter(shown).slice(0, 8)) {
    if (!el.hasAttribute('data-hover-target')) { el.setAttribute('data-hover-target', String(targets.length)); targets.push('chart') }
  }
  return targets
}
function hoverIssues({id, theme}) {
  const el = document.querySelector(`[data-hover-target="${id}"]`)
  if (!el) return []
  const scope = [el, ...el.querySelectorAll('*'), ...document.querySelectorAll('[role="tooltip"], .chart-tooltip, .tooltip, [class*="tooltip"]')]
  // layoutIssues is installed in the page by the audit (window.__layoutIssues).
  const issues = window.__layoutIssues({theme, only: scope})
  return issues.filter(i => i.kind === 'contrast')
}
module.exports = {layoutIssues, hoverTargets, hoverIssues}
