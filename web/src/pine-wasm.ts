// The Rust Pine engine as a WebAssembly module in a worker (pine-rs/pine-wasm):
// texts in and out of the module's memory. A read of the engine suspends the
// call it is made in until the page has answered (JSPI), so nothing is
// calculated twice.
type Exports = {memory:WebAssembly.Memory; reserve(length:number):number; start(flags:number):void; message(at:number,length:number):void}
type Suspendable = {Suspending:new(run:(...args:number[])=>Promise<number>)=>WebAssembly.ImportValue
  promising(run:Exports['message']):(at:number,length:number)=>Promise<void>}

/** Whether this browser can wait inside a call of a module. */
export const canSuspend = () => typeof WebAssembly === 'object' && 'Suspending' in WebAssembly && 'promising' in WebAssembly

/** What the engine cannot do starts with this; the page calculates it with the JavaScript engine. */
export const UNSUPPORTED = 'not supported yet: '

export type PineModule = {
  /** The bytes of its memory: it never shrinks. */
  readonly memory:number
  /** Answers a message; ends when all is sent. After an error it is done with. */
  message(text:string):Promise<void>
}

/** `prefetch`: the engine tells ahead what it will read (pine-session). */
const prefetch = 32

export function pineModule(module:WebAssembly.Module, {read,send}:{read(text:string):Promise<string>;send(text:string):void}): PineModule {
  const encoder = new TextEncoder(), decoder = new TextDecoder(), jspi = WebAssembly as unknown as Suspendable
  let panic: string|undefined
  const text = (at:number,length:number) => decoder.decode(new Uint8Array(exports.memory.buffer,at,length))
  function put(value:string): [number,number] {
    const bytes = encoder.encode(value), at = exports.reserve(bytes.length)
    new Uint8Array(exports.memory.buffer,at,bytes.length).set(bytes)
    return [at,bytes.length]
  }
  const exports = new WebAssembly.Instance(module,{pine:{
    clock:() => performance.now(),
    date:() => Date.now(),
    pow:Math.pow,
    send:(at:number,length:number) => send(text(at,length)),
    read:new jspi.Suspending(async (at,length,answerLength) => {
      const [answer,bytes] = put(await read(text(at,length)))
      new DataView(exports.memory.buffer).setUint32(answerLength,bytes,true)
      return answer
    }),
    panicked:(at:number,length:number) => {panic = text(at,length)},
    out_of_memory:() => {throw Error(UNSUPPORTED+'a script that needs this much memory')},
  }}).exports as unknown as Exports
  exports.start(prefetch)
  const run = jspi.promising(exports.message)
  return {
    get memory() {return exports.memory.buffer.byteLength},
    async message(value) {
      const [at,length] = put(value)
      try { await run(at,length) } catch (error) { throw panic ? Error(panic,{cause:error}) : error }
    },
  }
}
