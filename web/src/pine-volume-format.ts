const compactFormats = new Map<number, Intl.NumberFormat>()

export function formatPineVolume(value: number, precision = 0): string {
  const magnitude = Math.abs(value)
  // Pine honors plot precision below one thousand. Abbreviated units always
  // use up to two decimals, even when the plot requests another precision.
  const decimals = magnitude < 1000 && Number.isInteger(precision) && precision >= 0 && precision <= 16 ? precision : 2
  let format = compactFormats.get(decimals)
  if (!format) {
    format = new Intl.NumberFormat('en-US', {notation:'compact', maximumFractionDigits:decimals, useGrouping:false})
    compactFormats.set(decimals, format)
  }
  const number = format.format(magnitude).replace(/([KMBT])$/, '\u202f$1')
  return value < 0 && number !== '0' ? '−' + number : number
}
