// The 籌碼 tab's figures (components/BrokerChips.tsx).

// The broker app cuts its percentages to two decimals rather than rounding:
// 165 of 5212 lots reads 3.16%, not 3.17%.
export function truncatedPercent(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return '—'
  // Scale through a string so 0.0029 × 10000 is 29, not 28.999….
  const hundredths = Math.trunc(Number((v * 10000).toFixed(6)))
  return (hundredths / 100).toFixed(2) + '%'
}
