import type {Theme} from './theme'

// Chart colours written in the dark theme's values: tone() gives each one its
// light-theme counterpart by the same rules that made the CSS tokens
// (src/theme.css), so a chart matches the page around it. In the dark theme
// every colour is returned unchanged.
let active: Theme = 'dark'
/** Set by ThemeProvider while it renders, before any chart reads a colour. */
export const setToneTheme = (theme: Theme) => { active = theme }
export const toneTheme = () => active

type RGBA = {r: number; g: number; b: number; a: number}
function parse(value: string): RGBA | null {
  const v = value.trim().toLowerCase()
  let m = v.match(/^#([0-9a-f]{3,8})$/)
  if (m) {
    let h = m[1]
    if (h.length === 3 || h.length === 4) h = [...h].map(c => c + c).join('')
    if (h.length !== 6 && h.length !== 8) return null
    const n = [0, 2, 4, 6].map(i => h.length > i ? parseInt(h.slice(i, i + 2), 16) : 255)
    return {r: n[0], g: n[1], b: n[2], a: n[3] / 255}
  }
  m = v.match(/^rgba?\(([^)]+)\)$/)
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(x => x.endsWith('%') ? Number(x.slice(0, -1)) / 100 : Number(x))
    if (p.length < 3 || p.some(Number.isNaN)) return null
    return {r: p[0], g: p[1], b: p[2], a: p[3] ?? 1}
  }
  return null
}
function oklch({r, g, b}: RGBA) {
  const lin = (c: number) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  const [R, G, B] = [r, g, b].map(lin)
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B)
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B)
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B)
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  const Bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
  return {L, C: Math.hypot(A, Bb), H: (Math.atan2(Bb, A) * 180 / Math.PI + 360) % 360}
}
function rgb(L: number, C: number, H: number) {
  const a = C * Math.cos(H * Math.PI / 180), b = C * Math.sin(H * Math.PI / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s]
    .map(c => Math.round(Math.min(1, Math.max(0, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)) * 255))
}
const hex = (c: number[], alpha = 1) => '#' + c.map(v => v.toString(16).padStart(2, '0')).join('') +
  (alpha < 1 ? Math.round(alpha * 255).toString(16).padStart(2, '0') : '')
function lerp(points: number[][], x: number) {
  if (x <= points[0][0]) return points[0][1]
  for (let i = 1; i < points.length; i++) if (x <= points[i][0]) {
    const [x0, y0] = points[i - 1], [x1, y1] = points[i]
    return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
  }
  return points[points.length - 1][1]
}
// The same lightness curve as the CSS tokens: dark surfaces turn white,
// borders light grey, ink dark.
const curve = [[0.10, 0.95], [0.16, 0.965], [0.19, 0.99], [0.22, 1.0], [0.26, 0.97], [0.30, 0.935], [0.34, 0.895],
  [0.40, 0.83], [0.45, 0.76]]
// Past the borders, a chart's greys are labels and lines: dark enough to read
// at 4.5:1 on the light page, as the CSS text tokens.
const text = [[0.45, 0.53], [0.55, 0.49], [0.65, 0.44], [0.75, 0.39], [0.85, 0.31], [0.92, 0.24], [1.0, 0.17]]
const ink = (L: number) => Math.min(0.52, Math.max(0.38, 1.25 - L))

/** The light-theme counterpart of a dark-theme colour. */
export function lightTone(color: string): string {
  const c = parse(color)
  if (!c) return color
  const {L, C, H} = oklch(c)
  if (c.a < 1) {
    if (C < 0.02 && L < 0.2) return hex([0, 0, 0], Math.max(0.06, c.a * 0.32))
    if (C < 0.02 && L > 0.9) return hex([0, 0, 0], c.a)
    if (L < 0.35) return hex(rgb(0.985, C * 0.4, H), c.a)
    return hex(rgb(ink(L), Math.min(0.2, C * 1.1), H), c.a)
  }
  if (C < 0.012 && L > 0.98) return '#ffffff'
  const neutral = C < 0.012 || (C < 0.065 && H > 200 && H < 290)
  if (neutral) {
    const light = L >= 0.45 ? lerp(text, L) : lerp(curve, L)
    return hex(rgb(light, Math.min(C * 0.7, 0.035) * (light > 0.9 ? 0.35 : 1), H))   // near-white greys keep only a hint of blue
  }
  if (L >= 0.5) return hex(rgb(ink(L), Math.min(0.2, C * 1.15), H))
  return hex(rgb(lerp(curve, L), C * 0.45, H))
}

const cache = new Map<string, string>()
/** A chart colour in the current theme. */
export function tone(color: string): string {
  if (active === 'dark') return color
  let light = cache.get(color)
  if (light === undefined) { light = lightTone(color); cache.set(color, light) }
  return light
}
/** An object of dark-theme colours whose properties read in the current theme. */
export function themed<T extends Record<string, string>>(colors: T): T {
  const out = {} as T
  for (const key of Object.keys(colors) as (keyof T)[]) Object.defineProperty(out, key, {enumerable: true, get: () => tone(colors[key])})
  return out
}
