// The Rust Pine engine's messages as JSON texts: the server's process
// (pine-rust-engine.ts) and the stock page's worker (pine-rust-worker.ts).
// JSON has no NaN, infinity or negative zero: they travel as {"$num":"NaN"}.
// An undefined element of an array, which JSON turns into null, is
// {"$undef":true}.
function toWire(this: unknown, _key: string, value: unknown) {
  if (value === undefined) return Array.isArray(this) ? {$undef:true} : value
  return typeof value !== 'number' || (Number.isFinite(value) && !Object.is(value,-0)) ? value
    : {$num:Object.is(value,-0) ? '-0' : String(value)}
}
const marker = (value: any, key: string) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 1 && Object.hasOwn(value,key)
function fromWire(_key: string, value: any) {
  if (marker(value,'$num') && typeof value.$num === 'string') return Number(value.$num)
  // A reviver returning undefined would leave a hole; the array puts it back.
  if (Array.isArray(value)) for (let i = 0; i < value.length; i++) if (marker(value[i],'$undef') && value[i].$undef === true) value[i] = undefined
  return value
}
export const encodeText = (message: object) => JSON.stringify(message,toWire)
export const decodeText = (text: string) => text.includes('{"$') ? JSON.parse(text,fromWire) : JSON.parse(text)

const barFields = ['time','closeTime','open','high','low','close','volume'] as const
export type EngineBar = {[K in typeof barFields[number]]?: number|null} & {forming?: boolean; syntheticIndex?: number|null}
/** Bars as the engine reads them fastest (pine-rs/pine-session/src/wire.rs): a
 *  column of 64-bit floats for each field, in base64, a missing number as NaN.
 *  A price chart's bars have more to say, and go as they are. */
export function columnsOf(bars: readonly EngineBar[], base64: (bytes: Uint8Array) => string): object {
  const count = bars.length, columns = barFields.map(() => new Float64Array(count))
  let forming: Uint8Array | undefined
  for (let i = 0; i < count; i++) {
    const bar = bars[i]
    if (bar.syntheticIndex != null || bar.time == null || bar.closeTime == null) return bars
    for (let k = 0; k < barFields.length; k++) columns[k][i] = bar[barFields[k]] ?? NaN
    if (bar.forming) (forming ??= new Uint8Array(count))[i] = 1
  }
  const text = (array: Float64Array | Uint8Array) => base64(new Uint8Array(array.buffer,array.byteOffset,array.byteLength))
  return {count,columns:Object.fromEntries(barFields.map((field,k) => [field,text(columns[k])])),...(forming ? {forming:text(forming)} : {})}
}
