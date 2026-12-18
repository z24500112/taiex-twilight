// 布林帶寬 comes in two forms (2026-12-18): the international one, the
// bands' width over the middle band (快速選股's bandwidth), and 布林帶寬（下軌）,
// the width over the lower band (bandwidth_lower), which the stock page and
// the 當沖 page color by the user's scale:
//   ≤ 5 綠底白字 ｜ 5.01～9.99 綠字 ｜ 10～19.99 紅字 ｜ ≥ 20 紅底白字（可做逆勢）
// A value is judged as shown, to two decimals, so 5.004 reads 5.00 and is ≤ 5.

/** 布林帶寬（下軌） in percent: (upper − lower) ÷ lower × 100; unknown while the lower band is at or below zero. */
export function bandwidthOverLower(upper: number | null | undefined, lower: number | null | undefined): number | null {
  if (upper == null || lower == null || !Number.isFinite(upper) || !Number.isFinite(lower) || lower <= 0) return null
  return (upper - lower) / lower * 100
}

export type BandwidthLevel = { className: string; note: string; title: string }
const levels = {
  tight: { className: 'bandwidth-level bandwidth-tight', note: '', title: '布林帶寬（下軌）5% 以下' },
  narrow: { className: 'bandwidth-level bandwidth-narrow', note: '', title: '布林帶寬（下軌）5.01～9.99%' },
  wide: { className: 'bandwidth-level bandwidth-wide', note: '', title: '布林帶寬（下軌）10～19.99%' },
  extreme: { className: 'bandwidth-level bandwidth-extreme', note: '可做逆勢', title: '布林帶寬（下軌）20% 以上，可做逆勢' },
} satisfies Record<string, BandwidthLevel>

const shown = (percent: number) => Math.round(percent * 100) / 100

/** The color level of a 布林帶寬（下軌） value in percent. */
export function bandwidthLevel(percent: number | null | undefined): BandwidthLevel | null {
  if (percent == null || !Number.isFinite(percent)) return null
  const v = shown(percent)
  return v <= 5 ? levels.tight : v < 10 ? levels.narrow : v < 20 ? levels.wide : levels.extreme
}

/** A 布林帶寬 value in percent as shown, two decimals (the level reads the same digits). */
export function bandwidthText(percent: number | null | undefined): string {
  return percent == null || !Number.isFinite(percent) ? '—' : shown(percent).toFixed(2)
}

/** How the color scale reads, for notes beside the values. */
export const bandwidthScale = '5% 以下綠底白字、5.01～9.99% 綠字、10～19.99% 紅字、20% 以上紅底白字（可做逆勢）'
