// SPDX-License-Identifier: AGPL-3.0-only
//
// The bars of a chart or of a `read` as the Rust pine-host takes them
// (DESIGN-M3.md §M7.3): one column per field, its numbers as 64-bit
// little-endian floats in base64, instead of one JSON object per bar. 60,155
// bars are 4.5 MB instead of 10 MB, and Rust parses no decimal digits.
//
//   {count, columns: {time, closeTime, open, high, low, close, volume}, forming?}
//
// A missing price or volume (null) is NaN; `forming` has one byte a bar and is
// left out when no bar is forming. The array of objects is still accepted by
// the host, and the JavaScript engine only takes that; the bars of a price
// chart (`syntheticIndex`) always go as objects. Connecting this to
// web/src/pine-screen-host.ts is a later step (milestone M4).
'use strict'

const FIELDS = ['time', 'closeTime', 'open', 'high', 'low', 'close', 'volume']

/** The columns of an array of bars; those of a price chart as they are. */
function toColumns(bars) {
  if (bars.some(b => b.syntheticIndex != null)) return bars
  const count = bars.length
  const columns = {}
  for (const field of FIELDS) {
    const values = new Float64Array(count)
    for (let i = 0; i < count; i++) values[i] = bars[i][field] ?? NaN
    columns[field] = Buffer.from(values.buffer).toString('base64')
  }
  const out = {count, columns}
  if (bars.some(b => b.forming)) out.forming = Buffer.from(bars.map(b => b.forming ? 1 : 0)).toString('base64')
  return out
}

/** The bars again (tests). */
function fromColumns({count, columns, forming}) {
  const read = field => {
    const bytes = Buffer.from(columns[field], 'base64')
    return new Float64Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + count * 8))
  }
  const values = Object.fromEntries(FIELDS.map(f => [f, read(f)]))
  const flags = forming ? Buffer.from(forming, 'base64') : undefined
  return Array.from({length: count}, (_, i) => ({...Object.fromEntries(FIELDS.map(f => [f, values[f][i]])), forming: !!flags?.[i]}))
}

module.exports = {toColumns, fromColumns, FIELDS}
