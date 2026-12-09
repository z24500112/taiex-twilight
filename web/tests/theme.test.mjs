import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import {tone, lightTone, setToneTheme, themed} from '../src/theme-colors.ts'
import {volumeColors} from '../src/volume.ts'
import {EXTREMA_STYLE} from '../src/chart-extrema.ts'
import {MOVING_AVERAGES} from '../src/chart.ts'

const hex = c => { const h = c.slice(1); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)) }
const luminance = c => { const [r, g, b] = hex(c).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }

test('the dark theme keeps every chart colour exactly as before', () => {
  setToneTheme('dark')
  assert.equal(tone('#ee7f87'), '#ee7f87')
  assert.equal(tone('rgb(3 8 15 / 72%)'), 'rgb(3 8 15 / 72%)')
  assert.deepEqual({...volumeColors}, {up: '#ee7f87', down: '#62c7aa', flat: '#8996a8', mean5: '#dec18c', mean20: '#83bafa', ratio: '#c5a2ec'})
  assert.deepEqual({...EXTREMA_STYLE}, {high: '#ee7f87', low: '#62c7aa', background: '#0b1521', text: '#eef3fa'})
  assert.deepEqual(MOVING_AVERAGES.map(m => m.color), ['#8fc8ff', '#bba0ee', '#dec18c', '#79cfb0', '#ed9db0', '#eaa871'])
})

test('the light theme turns dark surfaces light and keeps labels and up/down colours readable', () => {
  setToneTheme('light')
  try {
    // Chart backgrounds and grid lines become light.
    assert.ok(luminance(tone('#0b1521')) > 0.85, tone('#0b1521'))
    assert.ok(luminance(tone('#1e2d40')) > 0.7, tone('#1e2d40'))
    // Axis labels and up/down colours read on white.
    for (const ink of ['#9db0ca', '#8294ac', '#ee7f87', '#62c7aa', '#dec18c']) assert.ok(contrast(tone(ink), '#ffffff') >= 3, ink + ' -> ' + tone(ink))
    // Up stays red, down stays green.
    const [ur, ug] = hex(tone('#ee7f87')), [dr, dg] = hex(tone('#62c7aa'))
    assert.ok(ur > ug && dg > dr)
    // Getters follow the theme; constants keep their dark values underneath.
    assert.notEqual(volumeColors.up, '#ee7f87')
    assert.equal(volumeColors.up, lightTone('#ee7f87'))
    assert.equal(themed({a: '#ffffff'}).a, '#ffffff')
    // A colour the conversion does not understand passes through.
    assert.equal(tone('transparent'), 'transparent')
  } finally { setToneTheme('dark') }
})

test('the light tokens keep text at 4.5:1 on the page and its panels', () => {
  const css = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8')
  const block = sel => Object.fromEntries([...css.slice(css.indexOf(sel + '{')).match(/\{([^}]*)\}/)[1].matchAll(/(--[\w-]+):([^;]+)/g)].map(m => [m[1], m[2].trim()]))
  const dark = block(':root'), light = block(':root[data-theme="light"]')
  assert.equal(Object.keys(dark).length, Object.keys(light).length)
  // The page's own names, as style.css's :root maps them to tokens.
  const root = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8').match(/:root\{([^}]*)\}/)[1]
  const token = name => root.match(new RegExp('(?:^|;)' + name + ':var\\((--[\\w-]+)\\)'))[1]
  const page = token('--bg'), panel = token('--panel'), text = token('color'), muted = token('--muted'), accent = token('--accent')
  // The dark theme keeps the site's colours exactly.
  assert.deepEqual([dark[page], dark[panel], dark[text], dark[muted], dark[accent]], ['#0c1119', '#121a25', '#dfe6ef', '#8390a3', '#dec18c'])
  assert.equal(light[page], '#f3f5f8')
  assert.equal(light[panel], '#ffffff')
  for (const name of [text, muted]) {
    assert.ok(contrast(light[name], light[page]) >= 4.5, `${name} ${light[name]} ${contrast(light[name], light[page]).toFixed(2)}`)
    assert.ok(contrast(light[name], light[panel]) >= 4.5, name)
  }
  assert.ok(contrast(light[accent], '#ffffff') >= 4.5)
  // The Pine workspace keeps the dark values in the light theme, and declares
  // the semantic names again so that they resolve to them there.
  const island = block(':root[data-theme="light"] .theme-dark-island')
  for (const name of Object.keys(dark)) assert.equal(island[name], dark[name], name)
  assert.equal(island['--panel'], `var(${panel})`)
})

// Found on the live site (2026-12-09): the signal and status badges' tinted
// backgrounds came out mid-tone in the light theme, under text of the same
// hue (籌碼轉空 4.03:1). Every badge keeps 4.5:1 on a white panel.
test('every badge keeps its text readable on its tint in the light theme', () => {
  const css = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8')
  const light = Object.fromEntries([...css.slice(css.indexOf(':root[data-theme="light"]{')).match(/\{([^}]*)\}/)[1].matchAll(/(--[\w-]+):([^;]+)/g)].map(m => [m[1], m[2].trim()]))
  const style = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  const base = style.match(/(?:^|\})\.badge\{([^}]*)\}/)[1]
  const token = (body, prop) => body.match(new RegExp('(?:^|;)' + prop + ':var\\((--[\\w-]+)\\)'))?.[1]
  const rgba = hex => { const h = hex.slice(1); return {rgb: [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1} }
  const over = (top, under) => top.rgb.map((c, i) => Math.round(c * top.a + under[i] * (1 - top.a)))
  const toHex = rgb => '#' + rgb.map(c => c.toString(16).padStart(2, '0')).join('')
  const rules = [['.badge', base], ...[...style.matchAll(/\.badge\.([\w.,\s-]+?)\{([^}]*)\}/g)].map(m => ['.badge.' + m[1], m[2]])]
  let checked = 0
  for (const [selector, body] of rules) {
    const color = token(body, 'color') ?? token(base, 'color'), background = token(body, 'background') ?? token(base, 'background')
    if (!color || !background) continue
    const bg = toHex(over(rgba(light[background]), [255, 255, 255]))
    const ink = toHex(over(rgba(light[color]), rgba(bg).rgb))
    assert.ok(contrast(ink, bg) >= 4.5, `${selector} ${light[color]} on ${light[background]}: ${contrast(ink, bg).toFixed(2)}:1`)
    checked++
  }
  assert.ok(checked >= 10, 'badge rules found: ' + checked)
})

test('theme-init applies the saved theme before the first paint', () => {
  const source = readFileSync(new URL('../public/theme-init.js', import.meta.url), 'utf8')
  const run = ({saved, light = false, storageFails = false, media = true}) => {
    const attrs = {}, meta = {content: ''}
    const context = {
      localStorage: {getItem: k => { if (storageFails) throw new Error('blocked'); return k === 'twstock:theme' ? saved ?? null : null }},
      document: {documentElement: {setAttribute: (k, v) => { attrs[k] = v }}, querySelector: () => ({setAttribute: (_, v) => { meta.content = v }})},
    }
    context.window = media ? {matchMedia: () => ({matches: light})} : {}
    vm.runInNewContext(source, context)
    return [attrs['data-theme'], attrs['data-theme-choice'], meta.content]
  }
  assert.deepEqual(run({}), ['dark', 'dark', '#0c1018'])
  assert.deepEqual(run({saved: 'light'}), ['light', 'light', '#f3f5f8'])
  assert.deepEqual(run({saved: 'system', light: true}), ['light', 'system', '#f3f5f8'])
  assert.deepEqual(run({saved: 'system', light: false}), ['dark', 'system', '#0c1018'])
  assert.deepEqual(run({saved: 'system', media: false}), ['dark', 'system', '#0c1018'])
  assert.deepEqual(run({saved: 'purple'}), ['dark', 'dark', '#0c1018'])
  assert.deepEqual(run({storageFails: true}), ['dark', 'dark', '#0c1018'])
})
