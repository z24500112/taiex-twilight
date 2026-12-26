// The Rust Pine engine (pine-rs/pine-host) in the place of the server's
// JavaScript worker: a child process that speaks the worker's messages, one
// JSON object a line. It answers what it cannot run with "not supported yet:
// …", and the caller calculates that stock with the JavaScript engine.
import {spawn} from 'node:child_process'
import {EventEmitter} from 'node:events'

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
export const encodeLine = (message: object) => JSON.stringify(message,toWire)+'\n'
export const decodeLine = (line: string) => JSON.parse(line,fromWire)

const barFields = ['time','closeTime','open','high','low','close','volume'] as const
type EngineBar = {[K in typeof barFields[number]]?: number|null} & {forming?: boolean; syntheticIndex?: number|null}
/** Bars as the engine reads them fastest (pine-rs/pine-host/src/wire.rs): a
 *  column of 64-bit floats for each field, in base64, a missing number as NaN.
 *  A price chart's bars have more to say, and go as they are. */
export function barColumns(bars: readonly EngineBar[]): object {
  const count = bars.length, columns = barFields.map(() => new Float64Array(count))
  let forming: Uint8Array | undefined
  for (let i = 0; i < count; i++) {
    const bar = bars[i]
    if (bar.syntheticIndex != null || bar.time == null || bar.closeTime == null) return bars
    for (let k = 0; k < barFields.length; k++) columns[k][i] = bar[barFields[k]] ?? NaN
    if (bar.forming) (forming ??= new Uint8Array(count))[i] = 1
  }
  const text = (array: Float64Array | Uint8Array) => Buffer.from(array.buffer,array.byteOffset,array.byteLength).toString('base64')
  return {count,columns:Object.fromEntries(barFields.map((field,k) => [field,text(columns[k])])),...(forming ? {forming:text(forming)} : {})}
}

/** The longest line of the engine's output read (below V8's string limit). */
const maxLine = 400*1024*1024

/** What the host uses of a worker thread, and of this engine. */
export type EngineWorker = {
  on(event: 'message', listener: (message: any) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  postMessage(message: object): void
  terminate(): unknown
}

/** The engine's process. One whose `done` said `reusable` may take another
 *  stock: it keeps the script it has compiled, and nothing else. */
export type RustProcess = EngineWorker & {
  /** Forgets the listeners of the stock before; false once it has ended. */
  again(): boolean
}

/** Starts the engine. It gets no environment: a member's script is what it runs. */
export function rustEngine(exe: string, args: string[] = []): RustProcess {
  const events = new EventEmitter()
  const child = spawn(exe,args,{stdio:['pipe','pipe','inherit'],windowsHide:true,env:{}})
  let closed = false
  // An error after the run has its answer, or once it is given up, is no news.
  const fail = (message: string) => { if (!closed) { closed = true; child.kill(); events.emit('error',Error(message)) } }
  events.on('error',() => {})
  child.on('error',error => fail('無法啟動 Rust Pine 引擎：'+error.message))
  child.on('close',(code,signal) => fail('Rust Pine 引擎意外結束（代碼 '+(code ?? signal)+'）'))
  child.stdin.on('error',() => {}) // it ended early: "close" says so
  // Lines are put together from the pipe's own pieces: a model is megabytes.
  let parts: Buffer[] = [], length = 0
  child.stdout.on('data',(chunk: Buffer) => {
    for (let from = 0; !closed;) {
      const newline = chunk.indexOf(10,from), end = newline < 0 ? chunk.length : newline
      length += end-from
      if (length > maxLine) return fail('Rust Pine 引擎的輸出太長')
      parts.push(chunk.subarray(from,end))
      if (newline < 0) return
      const line = Buffer.concat(parts).toString('utf8')
      parts = []; length = 0; from = newline+1
      if (!line.trim()) continue
      let message
      try { message = decodeLine(line) } catch { return fail('Rust Pine 引擎的輸出格式異常') }
      events.emit('message',message)
    }
  })
  return {
    on: (event: string, listener: (value: any) => void) => events.on(event,listener),
    postMessage: message => { if (!closed && child.stdin.writable) child.stdin.write(encodeLine(message)) },
    terminate: () => { closed = true; child.kill() },
    again: () => { events.removeAllListeners(); events.on('error',() => {}); return !closed },
  }
}

/** The engine's process between one stock and the next: kept while it may be
 *  used again, for `most` stocks. */
export function rustEngines(exe: string, args: string[] = [], most = 100) {
  let idle: {engine: RustProcess; used: number} | undefined
  const uses = new WeakMap<RustProcess,number>()
  return {
    take(): RustProcess {
      const kept = idle
      idle = undefined
      if (kept?.engine.again()) { uses.set(kept.engine,kept.used); return kept.engine }
      const engine = rustEngine(exe,args)
      uses.set(engine,0)
      return engine
    },
    /** `clean`: the stock before is done, its questions are answered and the engine said it is reusable. */
    give(engine: RustProcess, clean: boolean) {
      const used = (uses.get(engine) ?? most)+1
      if (!clean || used >= most || idle || !engine.again()) { engine.terminate(); return }
      idle = {engine,used}
    },
  }
}
