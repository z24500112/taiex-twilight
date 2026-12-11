// The trend line of the daily K's 外資／主力／投信 net buying panels: the
// running sum from the first day on screen, or the five-day average. Values
// are lots per day, null where the day's figure is missing.

export type ChipTrendMode = 'cumulative' | 'ma5' | 'off'
export const chipTrendModes: [ChipTrendMode, string][] = [['cumulative', '累計'], ['ma5', '5 日均'], ['off', '不顯示']]
export const chipTrendKey = 'twstock:chip-trend-line'

export function storedChipTrend(): ChipTrendMode {
  try {
    const v = localStorage.getItem(chipTrendKey)
    return v === 'ma5' || v === 'off' || v === 'cumulative' ? v : 'cumulative'
  } catch { return 'cumulative' }
}

// trendValues gives the line's value on each day from start to end (the
// days on screen) out of every loaded day's values. The running sum starts
// on the first day on screen; a day without a figure has no point (the line
// breaks) and the sum goes on after it. The five-day average reads the days
// before the screen too, and has no point when one of its days is missing.
export function trendValues(values: (number | null | undefined)[], start: number, end: number, mode: ChipTrendMode): (number | null)[] {
  const out: (number | null)[] = []
  if (mode === 'off') return values.slice(start, end).map(() => null)
  let sum = 0
  for (let i = start; i < end; i++) {
    const v = values[i]
    if (mode === 'cumulative') {
      if (v == null || !Number.isFinite(v)) { out.push(null); continue }
      sum += v
      out.push(sum)
      continue
    }
    if (i < 4) { out.push(null); continue }
    let total = 0, ok = true
    for (let j = i - 4; j <= i; j++) {
      const w = values[j]
      if (w == null || !Number.isFinite(w)) { ok = false; break }
      total += w
    }
    out.push(ok ? total / 5 : null)
  }
  return out
}

// trendScale is the largest size the line reaches on screen; 1 when none.
export function trendScale(line: (number | null)[]): number {
  const max = Math.max(0, ...line.map(v => v == null ? 0 : Math.abs(v)))
  return max > 0 ? max : 1
}

// trendPath draws the line, broken where a day has no point.
export function trendPath(line: (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '', open = false
  line.forEach((v, i) => {
    if (v == null) { open = false; return }
    d += `${open ? 'L' : 'M'}${x(i).toFixed(2)},${y(v).toFixed(2)}`
    open = true
  })
  return d
}
