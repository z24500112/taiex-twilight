// The Rust Pine engine as a WebAssembly module in a worker (pine-rs/pine-wasm):
// texts in and out of the module's memory. A read of the engine suspends the
// call it is made in until the page has answered (JSPI), so nothing is
// calculated twice. A run whose chart may go on suspends its call the same way,
// until the next message comes.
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
  /** Answers a message; ends when all is sent, one at a time. After an error it is done with. */
  message(text:string):Promise<void>
}

/** `prefetch`: the engine tells ahead what it will read; `goesOn`: a run waits for
 *  more bars; `patches`: and tells what these change of its model (pine-session). */
const prefetch = 32, goesOn = 64, patches = 128

export function pineModule(module:WebAssembly.Module, {read,send}:{read(text:string):Promise<string>;send(text:string):void}): PineModule {
  const encoder = new TextEncoder(), decoder = new TextDecoder(), jspi = WebAssembly as unknown as Suspendable
  let panic: string|undefined
  // The run that waits for the next message, and who waits for the engine to come to rest.
  let waiting: ((message:string)=>void)|undefined, rest = () => {}, fail = (_:unknown) => {}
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
    next:new jspi.Suspending(async length => {
      const [message,bytes] = put(await new Promise<string>(resolve => {waiting = resolve; rest()}))
      new DataView(exports.memory.buffer).setUint32(length,bytes,true)
      return message
    }),
    panicked:(at:number,length:number) => {panic = text(at,length)},
    out_of_memory:() => {throw Error(UNSUPPORTED+'a script that needs this much memory')},
  }}).exports as unknown as Exports
  exports.start(prefetch|goesOn|patches)
  const run = jspi.promising(exports.message)
  return {
    get memory() {return exports.memory.buffer.byteLength},
    message(value) {
      return new Promise<void>((resolve,reject) => {
        rest = resolve
        fail = error => reject(panic ? Error(panic,{cause:error}) : error)
        const go = waiting
        waiting = undefined
        if (go) go(value)
        // A run that waits ends within a later message.
        else run(...put(value)).then(() => rest(),error => fail(error))
      })
    },
  }
}
